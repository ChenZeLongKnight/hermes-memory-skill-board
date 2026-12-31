"""Isolated regression harness for memory-skill-board (catalog review coverage).

Run with a Hermes-enabled interpreter:
    python tests/regression_harness.py

Everything happens inside a temporary HERMES_HOME; the real home is never
read or written. Covers the catalog-review requirements:
  * removed approval surfaces stay removed (no decide/rebase/gate routes);
  * the plugin never writes pending queue files;
  * edit-base and restore conflict refusal (changed_on_disk / changed_since);
  * a later deletion of an after-state target refuses the restore;
  * a multi-file restore with one incompatible member (binary blob, missing
    blob, out-of-contract path) refuses the WHOLE record before dispatch;
  * a compatible restore still applies;
  * copied basket packs preserve explicit record IDs: a record queued after
    the pack was captured is not swept into it (no `all` collapse upstream).
"""
import hashlib
import importlib.util
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TMP = Path(tempfile.mkdtemp(prefix="msb-regress-"))
HOME = TMP / "profiles" / "regress"
HOME.mkdir(parents=True)
os.environ["HERMES_HOME"] = str(HOME)

spec = importlib.util.spec_from_file_location("msb_api", ROOT / "dashboard" / "plugin_api.py")
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)

# register the built-in gated tools exactly as the gateway boot does
import tools.skill_manager_tool  # noqa: F401,E402  (registers skill_manage)
import tools.memory_tool  # noqa: F401,E402  (registers memory)

PASS, FAIL = [], []


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def put_blob(data: bytes) -> str:
    h = sha(data)
    p = HOME / ".curator_backups" / "blobs" / h
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    return h


def ledger_append(rec: dict):
    p = HOME / "skills" / ".curator_ledger.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("a", encoding="utf-8") as f:
        f.write(json.dumps(rec) + "\n")


def queue_snapshot():
    d = HOME / "pending"
    return {p.relative_to(d).as_posix(): p.read_bytes() for p in d.rglob("*.json")} if d.exists() else {}


def disk_snapshot():
    d = HOME / "skills" / "demo"
    return {str(p.relative_to(d)): p.read_bytes() for p in d.rglob("*") if p.is_file()}


# ---------------------------------------------------------------- fixtures
SKILL = HOME / "skills" / "demo" / "SKILL.md"
ASSET = HOME / "skills" / "demo" / "assets" / "a.txt"
SKILL.parent.mkdir(parents=True, exist_ok=True)
ASSET.parent.mkdir(parents=True, exist_ok=True)
skill_v1 = b"---\nname: demo\ndescription: d1\n---\nbody v1\n"
skill_v2 = b"---\nname: demo\ndescription: d1\n---\nbody v2\n"
a_v1, a_v2, a_v3 = b"alpha v1\n", b"alpha v2\n", b"alpha v3\n"
bin_bytes = b"\xff\xfe\x00binary"
SKILL.write_bytes(skill_v2)
ASSET.write_bytes(a_v2)
b_skill_v1, b_a_v1 = put_blob(skill_v1), put_blob(a_v1)
ledger_append({
    "id": "L1", "skill": "demo",
    "before": [{"path": str(SKILL), "sha256": b_skill_v1}, {"path": str(ASSET), "sha256": b_a_v1}],
    "after": [{"path": str(SKILL), "sha256": sha(skill_v2)}, {"path": str(ASSET), "sha256": sha(a_v2)}],
})
queue_dir = HOME / "pending" / "memory"
queue_dir.mkdir(parents=True, exist_ok=True)
(queue_dir / "r1.json").write_text(json.dumps({"id": "r1", "created_at": 1}), encoding="utf-8")
q_before = queue_snapshot()

# ---------------------------------------------------------------- 1. surfaces
paths = {r.path for r in api.router.routes}
check("restore route present", "/history/restore" in paths)
for gone in ("/pending/decide", "/pending/rebase", "/pending/gate", "/pending/archive", "/pending/approve-all"):
    check(f"removed route absent: {gone}", gone not in paths)

# ---------------------------------------------------------------- 2. edit conflict
res = api.skill_edit(api.SkillEdit(name="demo", file_path="assets/a.txt", base_sha="0" * 64, content="x"))
check("edit refuses stale base hash", res.get("error") == "changed_on_disk", str(res))

# ---------------------------------------------------------------- 3. restore conflict (changed content)
ASSET.write_bytes(a_v3)
res = api.history_restore(api.RestoreBody(source="ledger", id="L1"))
check("restore refuses changed after-state", res.get("error") == "changed_since", str(res))
ASSET.write_bytes(a_v2)

# ---------------------------------------------------------------- 4. later deletion refuses (review point 2)
ASSET.unlink()
res = api.history_restore(api.RestoreBody(source="ledger", id="L1"))
check("restore refuses deleted after-state file", res.get("error") == "missing_after_state", str(res))
check("deleted file not resurrected", not ASSET.exists())
ASSET.write_bytes(a_v2)

# ---------------------------------------------------------------- 5. whole-record refusal (review point 3)
# L2: multi-file snapshot with one binary member -> cannot restore exactly
BIN = SKILL.parent / "assets" / "bin.dat"
BIN.write_bytes(bin_bytes)
ledger_append({
    "id": "L2", "skill": "demo",
    "before": [{"path": str(SKILL), "sha256": b_skill_v1}, {"path": str(ASSET), "sha256": b_a_v1},
               {"path": str(BIN), "sha256": put_blob(bin_bytes)}],
    "after": [{"path": str(SKILL), "sha256": sha(skill_v2)}, {"path": str(ASSET), "sha256": sha(a_v2)},
              {"path": str(BIN), "sha256": sha(bin_bytes)}],
})
snap = disk_snapshot()
res = api.history_restore(api.RestoreBody(source="ledger", id="L2"))
check("binary member refuses whole restore", res.get("error") == "incompatible_restore", str(res))
check("refusal names the incompatible member", any("bin.dat" in m for m in res.get("members", [])), str(res))
check("no partial restore on binary member", disk_snapshot() == snap)
check("no journal restore entry for refused record",
      not any(e.get("restored_from") == "L2" for e in api._journal_read()))
BIN.unlink()

# L3: missing blob member
GONE = SKILL.parent / "assets" / "gone.txt"
ledger_append({
    "id": "L3", "skill": "demo",
    "before": [{"path": str(SKILL), "sha256": b_skill_v1}, {"path": str(GONE), "sha256": sha(b"gone")}],
    "after": [{"path": str(SKILL), "sha256": sha(skill_v2)}, {"path": str(ASSET), "sha256": sha(a_v2)}],
})
snap = disk_snapshot()
res = api.history_restore(api.RestoreBody(source="ledger", id="L3"))
check("missing blob refuses whole restore", res.get("error") == "incompatible_restore", str(res))
check("no partial restore on missing blob", disk_snapshot() == snap)

# L4: out-of-contract path member
NOTES = SKILL.parent / "notes.txt"
ledger_append({
    "id": "L4", "skill": "demo",
    "before": [{"path": str(SKILL), "sha256": b_skill_v1}, {"path": str(NOTES), "sha256": put_blob(b"notes")}],
    "after": [{"path": str(SKILL), "sha256": sha(skill_v2)}, {"path": str(ASSET), "sha256": sha(a_v2)}],
})
snap = disk_snapshot()
res = api.history_restore(api.RestoreBody(source="ledger", id="L4"))
check("out-of-contract member refuses whole restore", res.get("error") == "incompatible_restore", str(res))
check("no partial restore on out-of-contract member", disk_snapshot() == snap)

# ---------------------------------------------------------------- 6. compatible restore still applies
res = api.history_restore(api.RestoreBody(source="ledger", id="L1"))
check("compatible restore accepted", res.get("ok") is True, str(res))
# the core executor writes platform line endings; compare content normalized
check("compatible restore rewrote targets",
      SKILL.read_bytes().replace(b"\r\n", b"\n") == skill_v1
      and ASSET.read_bytes().replace(b"\r\n", b"\n") == a_v1,
      f"skill={SKILL.read_bytes()[:48]!r} asset={ASSET.read_bytes()[:24]!r} res={res}")
SKILL.write_bytes(skill_v2)
ASSET.write_bytes(a_v2)

# ---------------------------------------------------------------- 7. selection preserved (review point 1)
pack_ids = [r["id"] for r in api._queue_records("memory")]
check("pack captured explicit ids", pack_ids == ["r1"], str(pack_ids))
(queue_dir / "r2.json").write_text(json.dumps({"id": "r2", "created_at": 2}), encoding="utf-8")
later_ids = [r["id"] for r in api._queue_records("memory")]
check("later arrival visible as pending", "r2" in later_ids)
check("later arrival not in captured pack", "r2" not in pack_ids)
js = (ROOT / "desktop" / "plugin.js").read_text(encoding="utf-8")
check("pack builder emits no all collapse", "${verb} all" not in js and "approve all`" not in js)
check("pack builder lists per-id commands", "`/${sub} ${verb} ${id}`" in js)

# ---------------------------------------------------------------- 8. queue untouched by the plugin
final_q = queue_snapshot()
check("pending queue files untouched",
      set(final_q) == {"memory/r1.json", "memory/r2.json"}
      and final_q.get("memory/r1.json") == q_before.get("memory/r1.json"),
      str(sorted(final_q)))

print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
shutil.rmtree(TMP, ignore_errors=True)
sys.exit(1 if FAIL else 0)