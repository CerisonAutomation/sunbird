use anyhow::{anyhow, Context, Result};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::time::Duration;
use time::OffsetDateTime;
use uuid::Uuid;

pub const TOKEN_PREFIX_V1: &str = "sb1";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SeatClaims {
    pub v: u32,
    pub player_id: Uuid,
    pub room_id: Uuid,
    pub seat_id: Uuid,
    pub generation: u64,
    pub issued_at_unix: i64,
    pub expires_at_unix: i64,
}

#[derive(Clone)]
pub struct SeatTokenIssuer {
    key: Vec<u8>,
    ttl: Duration,
}

impl SeatTokenIssuer {
    pub fn new(secret: &[u8], ttl: Duration) -> Self {
        Self {
            key: secret.to_vec(),
            ttl,
        }
    }

    pub fn issue(
        &self,
        player_id: Uuid,
        room_id: Uuid,
        seat_id: Uuid,
        generation: u64,
    ) -> Result<String> {
        let now = OffsetDateTime::now_utc();
        self.issue_at(player_id, room_id, seat_id, generation, now)
    }

    fn issue_at(
        &self,
        player_id: Uuid,
        room_id: Uuid,
        seat_id: Uuid,
        generation: u64,
        issued: OffsetDateTime,
    ) -> Result<String> {
        let claims = SeatClaims {
            v: sunbird_protocol::PROTOCOL_VERSION,
            player_id,
            room_id,
            seat_id,
            generation,
            issued_at_unix: issued.unix_timestamp(),
            expires_at_unix: (issued + self.ttl).unix_timestamp(),
        };
        let payload = serde_json::to_vec(&claims).context("failed to encode seat claims")?;
        let payload64 =
            base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, payload);
        let signature = self.sign(payload64.as_bytes())?;
        Ok(format!("{TOKEN_PREFIX_V1}.{payload64}.{signature}"))
    }

    /// Verifies a seat token. Enforced on the WS reconnect handshake
    /// (`ws::handle` for `ClientMessage::Reconnect`): signature, exact
    /// room/seat binding, expiry, and the seat's CURRENT generation — a
    /// captured or stale token is rejected.
    pub fn verify(&self, token: &str) -> Result<SeatClaims> {
        let mut parts = token.splitn(3, '.');
        let prefix = parts
            .next()
            .ok_or_else(|| anyhow!("token format is invalid"))?;
        let payload64 = parts
            .next()
            .ok_or_else(|| anyhow!("token format is invalid"))?;
        let signature = parts
            .next()
            .ok_or_else(|| anyhow!("token format is invalid"))?;
        if prefix != TOKEN_PREFIX_V1 {
            return Err(anyhow!("unsupported token prefix"));
        }
        let signature = hex::decode(signature).context("invalid token signature")?;
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&self.key)
            .map_err(|_| anyhow!("invalid signing key"))?;
        mac.update(payload64.as_bytes());
        mac.verify_slice(&signature)
            .map_err(|_| anyhow!("token signature mismatch"))?;
        let payload =
            base64::Engine::decode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, payload64)
                .context("invalid token payload")?;
        let claims: SeatClaims =
            serde_json::from_slice(&payload).context("invalid token claims")?;
        if claims.v != sunbird_protocol::PROTOCOL_VERSION {
            return Err(anyhow!("unsupported claim version"));
        }
        if OffsetDateTime::now_utc().unix_timestamp() >= claims.expires_at_unix {
            return Err(anyhow!("token expired"));
        }
        Ok(claims)
    }

    fn sign(&self, payload: &[u8]) -> Result<String> {
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&self.key)
            .map_err(|_| anyhow!("invalid signing key"))?;
        mac.update(payload);
        Ok(hex::encode(mac.finalize().into_bytes()))
    }
}

type HmacSha256 = Hmac<Sha256>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_and_verify() {
        let issuer = SeatTokenIssuer::new(
            b"01234567890123456789012345678901",
            Duration::from_secs(300),
        );
        let player = Uuid::new_v4();
        let room = Uuid::new_v4();
        let seat = Uuid::new_v4();
        let token = issuer.issue(player, room, seat, 7).expect("issue token");
        let claims = issuer.verify(&token).expect("verify token");
        assert_eq!(claims.player_id, player);
        assert_eq!(claims.room_id, room);
        assert_eq!(claims.seat_id, seat);
        assert_eq!(claims.generation, 7);
    }

    #[test]
    fn tampered_token_rejected() {
        let issuer = SeatTokenIssuer::new(
            b"01234567890123456789012345678901",
            Duration::from_secs(300),
        );
        let token = issuer
            .issue(Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4(), 1)
            .expect("issue");
        // Flip the last signature nibble to one that is guaranteed to differ.
        // This used to always write '0', which left the token byte-identical
        // whenever the signature already ended in '0' — 1 in 16, since sign()
        // is hex::encode — so the test failed on roughly one CI run in sixteen.
        let last = token
            .chars()
            .next_back()
            .expect("issued token is non-empty");
        let flipped = if last == '0' { '1' } else { '0' };
        let mut bad = token.clone();
        bad.replace_range(token.len() - 1.., &flipped.to_string());
        assert_ne!(bad, token, "tampering must actually change the token");
        assert!(issuer.verify(&bad).is_err());
    }

    #[test]
    fn expired_and_noncanonical_signature_tokens_are_rejected() {
        let issuer = SeatTokenIssuer::new(
            b"unit-test-only-credential-material",
            Duration::from_secs(30),
        );
        let expired = issuer
            .issue_at(
                Uuid::new_v4(),
                Uuid::new_v4(),
                Uuid::new_v4(),
                1,
                OffsetDateTime::now_utc() - Duration::from_secs(60),
            )
            .unwrap();
        assert!(issuer.verify(&expired).is_err());
        let valid = issuer
            .issue(Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4(), 1)
            .unwrap();
        assert!(issuer.verify(&(valid + &"00".repeat(256))).is_err());
    }

    #[test]
    fn wrong_prefix_rejected() {
        let issuer = SeatTokenIssuer::new(
            b"01234567890123456789012345678901",
            Duration::from_secs(300),
        );
        assert!(issuer.verify("sb0.x.y").is_err());
    }
}
