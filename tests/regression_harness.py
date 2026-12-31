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
    blob, corrupt blob, out-of-contract path, bytes the published text write
    cannot reproduce) refuses the WHOLE record before dispatch;
  * a compatible restore still applies, byte-exactly;
  * a record that could never be restored (out-of-contract member) is not
    advertised as restorable in the history list or the diff;
  * copied basket packs preserve explicit record IDs: a record queued after
    the pack was captured is not swept into it (no `all` collapse upstream);
  * records outside the core's pending id space are never listed, so no id
    from outside it can reach a copied command.
"""
import hashlib
import importlib.util
import json
import os
import re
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
def native(text: str) -> bytes:
    """*text* as the core's text write leaves it on this platform."""
    return text.replace("\n", os.linesep).encode("utf-8")


SKILL = HOME / "skills" / "demo" / "SKILL.md"
ASSET = HOME / "skills" / "demo" / "assets" / "a.txt"
SKILL.parent.mkdir(parents=True, exist_ok=True)
ASSET.parent.mkdir(parents=True, exist_ok=True)
skill_v1 = native("---\nname: demo\ndescription: d1\n---\nbody v1\n")
skill_v2 = native("---\nname: demo\ndescription: d1\n---\nbody v2\n")
a_v1, a_v2, a_v3 = native("alpha v1\n"), native("alpha v2\n"), native("alpha v3\n")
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
R1, R2 = "a1b2c3d4", "e5f60718"  # core pending ids: 8 hex chars, file stem == record id
(queue_dir / f"{R1}.json").write_text(json.dumps({
    "id": R1, "subsystem": "memory", "created_at": 1,
    "payload": {"action": "add", "target": "memory", "content": "note"},
}), encoding="utf-8")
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

# A record that could never be restored is not advertised as restorable.
rows = api.history(subsystem="skills", q="", limit=150)["rows"]
row = next(r for r in rows if r["id"] == "L4")
check("out-of-contract member marks the row not restorable",
      row["restorable"] is False and any("notes.txt" in b for b in row["restore_blockers"]), str(row))
row = next(r for r in rows if r["id"] == "L1")
check("compatible row stays restorable", row["restorable"] is True and not row["restore_blockers"], str(row))
det = api.history_diff(source="ledger", id="L4")
check("out-of-contract member hides the restore action",
      det.get("restorable") is False
      and any("notes.txt" in b for b in det.get("restore_blockers") or []),
      str(det.get("restore_blockers")))

# ---------------------------------------------------------------- 6. compatible restore still applies
res = api.history_restore(api.RestoreBody(source="ledger", id="L1"))
check("compatible restore accepted", res.get("ok") is True, str(res))
check("compatible restore rewrote targets byte-exactly",
      SKILL.read_bytes() == skill_v1 and ASSET.read_bytes() == a_v1,
      f"skill={SKILL.read_bytes()[:48]!r} asset={ASSET.read_bytes()[:24]!r} res={res}")
SKILL.write_bytes(skill_v2)
ASSET.write_bytes(a_v2)

# ---------------------------------------------------------------- 6b. corrupt blob / unreproducible bytes
CORRUPT = SKILL.parent / "assets" / "corrupt.txt"
CORRUPT.write_bytes(native("corrupt v2\n"))
corrupt_sha = sha(b"corrupt v1\n")
corrupt_blob = HOME / ".curator_backups" / "blobs" / corrupt_sha
corrupt_blob.parent.mkdir(parents=True, exist_ok=True)
corrupt_blob.write_bytes(b"tampered")  # content no longer matches its digest
ledger_append({
    "id": "L5", "skill": "demo",
    "before": [{"path": str(SKILL), "sha256": b_skill_v1}, {"path": str(CORRUPT), "sha256": corrupt_sha}],
    "after": [{"path": str(SKILL), "sha256": sha(skill_v2)},
              {"path": str(CORRUPT), "sha256": sha(CORRUPT.read_bytes())}],
})
snap = disk_snapshot()
res = api.history_restore(api.RestoreBody(source="ledger", id="L5"))
check("corrupt blob refuses whole restore", res.get("error") == "incompatible_restore", str(res))
check("no partial restore on corrupt blob", disk_snapshot() == snap)
CORRUPT.unlink()

# An LF snapshot cannot come back byte-exactly where the core's text write emits CRLF.
LF = SKILL.parent / "assets" / "lf.txt"
LF.write_bytes(native("line one\nline two\n"))
ledger_append({
    "id": "L6", "skill": "demo",
    "before": [{"path": str(SKILL), "sha256": b_skill_v1},
               {"path": str(LF), "sha256": put_blob(b"line one\nline two\n")}],
    "after": [{"path": str(SKILL), "sha256": sha(skill_v2)}, {"path": str(LF), "sha256": sha(LF.read_bytes())}],
})
snap = disk_snapshot()
res = api.history_restore(api.RestoreBody(source="ledger", id="L6"))
if os.linesep == "\n":
    check("LF snapshot restores byte-exactly where the platform writes LF", res.get("ok") is True, str(res))
else:
    check("snapshot the platform write cannot reproduce refuses whole restore",
          res.get("error") == "incompatible_restore", str(res))
    check("no partial restore on unreproducible member", disk_snapshot() == snap)
SKILL.write_bytes(skill_v2)
ASSET.write_bytes(a_v2)
LF.unlink()

# ---------------------------------------------------------------- 7. selection preserved (review point 1)
pack_ids = [r["id"] for r in api._queue_records("memory")]
pack_cmds = [c for r in api._queue_records("memory")
             for c in api._pending_record(r, "memory")["commands"].values()]
check("pack captured explicit ids", pack_ids == [R1], str(pack_ids))
check("captured pack commands carry only explicit core ids",
      pack_cmds and all(re.fullmatch(r"/(memory|skills) (approve|reject|diff) [0-9a-f]{8}", c)
                        for c in pack_cmds),
      str(pack_cmds))
(queue_dir / f"{R2}.json").write_text(json.dumps({
    "id": R2, "subsystem": "memory", "created_at": 2,
    "payload": {"action": "add", "target": "memory", "content": "later"},
}), encoding="utf-8")
later_ids = [r["id"] for r in api._queue_records("memory")]
check("later arrival visible as pending", R2 in later_ids)
check("later arrival not in captured pack", R2 not in pack_ids)
check("later arrival absent from captured commands",
      not any(R2 in c for c in pack_cmds), str(pack_cmds))
# Records the core would not list (bad id shape, id != file stem) never reach a command.
(queue_dir / "not-an-id.json").write_text(json.dumps({"id": "not-an-id", "created_at": 3}), encoding="utf-8")
(queue_dir / "deadbeef.json").write_text(json.dumps({"id": "0badc0de", "created_at": 4}), encoding="utf-8")
listed = [r["id"] for r in api._queue_records("memory")]
check("records outside the core id space are not listed", listed == [R1, R2], str(listed))
check("pack command carries the explicit id",
      api._pending_record(api._queue_records("memory")[0], "memory")["commands"]["approve"]
      == f"/memory approve {R1}")
js = (ROOT / "desktop" / "plugin.js").read_text(encoding="utf-8")
check("pack builder emits no all collapse", "${verb} all" not in js and "approve all`" not in js)
check("pack builder lists per-id commands", "`/${sub} ${verb} ${id}`" in js)

# ---------------------------------------------------------------- 8. queue untouched by the plugin
final_q = queue_snapshot()
check("pending queue files untouched",
      set(final_q) == {f"memory/{R1}.json", f"memory/{R2}.json",
                       "memory/not-an-id.json", "memory/deadbeef.json"}
      and final_q.get(f"memory/{R1}.json") == q_before.get(f"memory/{R1}.json"),
      str(sorted(final_q)))

print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
shutil.rmtree(TMP, ignore_errors=True)
sys.exit(1 if FAIL else 0)