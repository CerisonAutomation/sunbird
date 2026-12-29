import { strict as assert } from "node:assert";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const audit = fileURLToPath(new URL("./audit-i18n.mjs", import.meta.url));
const baseline = (overrides = {}) => {
  const categories = { toast: 0, screenTitle: 0, ariaLabel: 0, buttonLabel: 0, ...overrides };
  return JSON.stringify({ categories, total: Object.values(categories).reduce((a, b) => a + b, 0) });
};

function fixture(source, baselineText, run) {
  const root = mkdtempSync(join(tmpdir(), "sunbird-i18n-audit-"));
  try {
    for (const dir of ["scripts", "docs", "src/game"]) mkdirSync(join(root, dir), { recursive: true });
    const script = join(root, "scripts/audit-i18n.mjs");
    const debt = join(root, "docs/i18n-debt.json");
    copyFileSync(audit, script);
    writeFileSync(join(root, "src/game/sample.ts"), source);
    if (baselineText !== undefined) writeFileSync(debt, baselineText);
    run((...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" }), () => readFileSync(debt, "utf8"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("translated toast calls with newlines or spaces remain outside the literal debt count", () => {
  fixture('this.hud.toast(\n t("key"));\nhud.toast( t ("key"));', baseline(), (run) => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
  });
});

test("a real literal toast still fails the ratchet", () => {
  fixture('hud.toast("Untranslated");', baseline(), (run) => {
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /toast \+1/);
  });
});

test("bless rejects a category increase even when total debt falls, without rewriting baseline", () => {
  const initial = baseline({ ariaLabel: 2 });
  fixture('hud.toast("New debt");', initial, (run, readBaseline) => {
    const result = run("--bless");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /toast \+1/);
    assert.equal(readBaseline(), initial);
  });
});

test("bless records a genuine non-increasing improvement", () => {
  fixture('hud.toast("Existing debt");', baseline({ toast: 2 }), (run, readBaseline) => {
    const result = run("--bless");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readBaseline()).categories.toast, 1);
  });
});

test("bless with no improvement leaves the baseline byte-for-byte unchanged", () => {
  const initial = baseline({ toast: 1 });
  fixture('hud.toast("Existing debt");', initial, (run, readBaseline) => {
    const result = run("--bless");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readBaseline(), initial);
  });
});

test("a damaged or semantically invalid baseline cannot be silently replaced by bless", () => {
  for (const initial of ['{broken', 'null', '{"categories":{},"total":0}', baseline({ toast: -1 })]) {
    fixture('hud.toast("Existing debt");', initial, (run, readBaseline) => {
      const result = run("--bless");
      assert.equal(result.status, 1);
      assert.equal(readBaseline(), initial);
    });
  }
});

test("bless can bootstrap a genuinely missing baseline", () => {
  fixture('hud.toast("Existing debt");', undefined, (run, readBaseline) => {
    const result = run("--bless");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readBaseline()).total, 1);
  });
});
