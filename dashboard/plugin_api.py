"""Memory & Skill Board — backend API, mounted at /api/plugins/memory-skill-board/.

Thin wrappers around the core's OWN write paths so the board and the slash
commands can never drift:

  pending review   approval.write_approval + tools.memory_tool.apply_memory_pending
                   + tools.skill_manager_tool.apply_skill_pending (the exact replay
                   /memory approve and /skills approve run)
  direct edits     MemoryStore methods (a user action, no gate) and apply_skill_pending
  skill history    skills/.curator_ledger.jsonl + .curator_backups/blobs (core ledger)
  memory history   plugin-data/memory-skill-board/journal.jsonl (this plugin's own
                   append-only journal; every applied change keeps before/after snapshots)

Profile isolation: the gateway scopes every request to the acting profile
(_config_profile_scope), so get_hermes_home() inside a handler is that profile's
home. Nothing here touches another profile's files.
"""

from __future__ import annotations

import difflib
import hashlib
import json
import logging
import re
import threading
import uuid
from datetime import datetime, timezone
from functools import wraps
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse
from pydantic import BaseModel

logger = logging.getLogger(__name__)
router = APIRouter()

PLUGIN_ID = "memory-skill-board"
VERSION = "0.3.0"

_JOURNAL_LOCK = threading.Lock()
_MAX_JOURNAL_BYTES = 2 * 1024 * 1024
_JOURNAL_KEEP = 1000
_TEXT_LIMIT = 1024 * 1024
_MAX_FILES_PER_SKILL = 400

_TEXT_SUFFIXES = {".md", ".txt", ".py", ".sh", ".json", ".yaml", ".yml", ".js", ".ts",
                  ".csv", ".toml", ".cfg", ".ini", ".html", ".css", ".xml", ".rst", ".mjs"}


# --------------------------------------------------------------------------- helpers

def _endpoint(fn):
    """Business failures answer {ok: False, error}; unexpected ones become 500 JSON."""
    @wraps(fn)
    def wrapper(*a, **kw):
        try:
            return fn(*a, **kw)
        except Exception as e:  # noqa: BLE001 — surface, never crash the host
            logger.exception("memory-skill-board endpoint failed: %s", fn.__name__)
            return JSONResponse({"ok": False, "error": str(e)}, status_code=500)
    return wrapper


def _home() -> Path:
    from hermes_constants import get_hermes_home
    return get_hermes_home()


def _profile_name() -> str:
    home = _home()
    return home.name if home.parent.name == "profiles" else "default"


def _wa():
    from approval import write_approval as wa
    return wa


def _store():
    from tools.memory_tool import load_on_disk_store
    return load_on_disk_store()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _sha_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha(path: Path) -> str:
    try:
        return _sha_bytes(path.read_bytes()) if path.exists() else _sha_bytes(b"")
    except OSError:
        return _sha_bytes(b"")


def _read_text(path: Path) -> Optional[str]:
    try:
        data = path.read_bytes()
    except OSError:
        return None
    if len(data) > _TEXT_LIMIT:
        return None
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return None


def _journal_path() -> Path:
    return _home() / "plugin-data" / PLUGIN_ID / "journal.jsonl"


def _journal_append(entry: dict[str, Any]) -> None:
    """Append-only decision/edit journal. Best effort: a journal failure never
    blocks the underlying write (same contract as the core skill ledger)."""
    entry = {"id": uuid.uuid4().hex[:12], "ts": _now(), **entry}
    try:
        p = _journal_path()
        with _JOURNAL_LOCK:
            p.parent.mkdir(parents=True, exist_ok=True)
            with open(p, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
            if p.stat().st_size > _MAX_JOURNAL_BYTES:
                lines = p.read_text(encoding="utf-8").splitlines()[-_JOURNAL_KEEP:]
                tmp = p.with_suffix(".tmp")
                tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
                tmp.replace(p)
    except Exception:
        logger.warning("board journal append failed", exc_info=True)


def _journal_read() -> list[dict[str, Any]]:
    p = _journal_path()
    if not p.exists():
        return []
    out = []
    try:
        for line in p.read_text(encoding="utf-8").splitlines():
            try:
                rec = json.loads(line)
                if isinstance(rec, dict):
                    out.append(rec)
            except ValueError:
                continue
    except OSError:
        return []
    return out


def _usage() -> dict[str, Any]:
    p = _home() / "skills" / ".usage.json"
    try:
        data = json.loads(p.read_text(encoding="utf-8-sig"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _frontmatter(text: str) -> dict[str, str]:
    """Small local frontmatter reader (name/description) for display only."""
    out: dict[str, str] = {}
    if not text.startswith("---"):
        return out
    end = text.find("\n---", 3)
    block = text[3:end] if end != -1 else text[3:4000]
    for key in ("name", "description"):
        m = re.search(rf"^{key}:\s*(.+)$", block, re.MULTILINE)
        if m:
            out[key] = m.group(1).strip().strip("'\"")
    return out


def _skill_index(include_archived: bool = False, with_files: bool = True) -> list[dict[str, Any]]:
    """Every skill package under this profile's skills root (and optionally .archive).
    ``with_files=False`` skips the per-package file walk (cheap counts for polling)."""
    home = _home()
    root = home / "skills"
    usage = _usage()
    out: list[dict[str, Any]] = []

    def scan(base: Path, archived: bool) -> None:
        if not base.exists():
            return
        for md in sorted(base.rglob("SKILL.md")):
            d = md.parent
            try:
                rel = d.relative_to(base)
            except ValueError:
                continue
            if any(part.startswith(".") for part in rel.parts):
                continue
            text = _read_text(md) or ""
            fm = _frontmatter(text)
            dir_name = d.name
            name = fm.get("name") or dir_name
            category = rel.parts[0] if len(rel.parts) > 1 else ""
            files = []
            if with_files:
                for f in sorted(d.rglob("*")):
                    if not f.is_file():
                        continue
                    frel = f.relative_to(d)
                    if any(part.startswith(".") for part in frel.parts):
                        continue
                    try:
                        size = f.stat().st_size
                    except OSError:
                        size = 0
                    files.append({"path": frel.as_posix(), "size": size})
                    if len(files) >= _MAX_FILES_PER_SKILL:
                        break
            u = usage.get(name) or usage.get(dir_name) or {}
            out.append({
                "name": name, "dir_name": dir_name, "category": category,
                "description": fm.get("description", ""), "archived": archived,
                "state": "archived" if archived else (u.get("state") or "active"),
                "created_by": u.get("created_by"), "pinned": bool(u.get("pinned")),
                "use_count": u.get("use_count", 0), "patch_count": u.get("patch_count", 0),
                "last_used_at": u.get("last_used_at"), "last_patched_at": u.get("last_patched_at"),
                "created_at": u.get("created_at"),
                "files": files, "skill_md_size": len(text),
            })

    scan(root, False)
    if include_archived:
        scan(root / ".archive", True)
    out.sort(key=lambda s: (s["archived"], s["name"].lower()))
    return out


def _find_skill_dir(name: str) -> Optional[Path]:
    """Resolve a skill package dir by frontmatter name or directory name."""
    home = _home()
    for base, archived in ((home / "skills", False), (home / "skills" / ".archive", True)):
        if not base.exists():
            continue
        for md in base.rglob("SKILL.md"):
            d = md.parent
            try:
                rel = d.relative_to(base)
            except ValueError:
                continue
            if any(part.startswith(".") for part in rel.parts):
                continue
            if d.name == name:
                return d
            fm = _frontmatter(_read_text(md) or "")
            if fm.get("name") == name:
                return d
    return None


def _safe_skill_file(name: str, rel: str) -> tuple[Optional[Path], Optional[str]]:
    d = _find_skill_dir(name)
    if d is None:
        return None, f"skill '{name}' not found in this profile"
    if not rel or rel.startswith("/") or ".." in Path(rel).parts:
        return None, "invalid file path"
    p = (d / rel).resolve()
    if not p.is_relative_to(d.resolve()):
        return None, "path escapes the skill package"
    if p.is_symlink():
        return None, "symlinked files are not editable here"
    return p, None


def _target_state(store, target: str) -> dict[str, Any]:
    path = store._path_for(target)
    return {
        "target": target,
        "filename": path.name,
        "entries": list(store._entries_for(target)),
        "chars": store._char_count(target),
        "limit": store._char_limit(target),
        "enabled": store.target_enabled(target),
        "sha": _sha(path),
    }


def _editable_field(subsystem: str, op: dict) -> Optional[str]:
    """Which raw payload field carries the amendable text of an op, if any.
    Destructive ops (remove/delete/remove_file) and match keys stay untouched."""
    a = op.get("action", "")
    if subsystem == "memory":
        if a in ("add", "replace", "patch"):
            if "content" in op:
                return "content"
            if "new_text" in op:
                return "new_text"
        return None
    if a in ("create", "write_file", "edit", "patch"):
        if op.get("content") is not None:
            return "content"
        if "new_string" in op:
            return "new_string"
    return None


def _frontmatter_error(content: str) -> Optional[str]:
    """Pre-check a SKILL.md rewrite with the core's own frontmatter validator
    (same rules the apply path enforces), so a broken staged write is fixable
    in the editor instead of reject only."""
    try:
        from tools.skill_manager_tool import _validate_frontmatter
        return _validate_frontmatter(content)
    except Exception:
        logger.debug("frontmatter pre-check unavailable", exc_info=True)
        return None


def _memory_ops(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Per-op view of a staged memory write, with the pinned entry and the
    exact text a patch/replace would leave behind."""
    action = payload.get("action")
    if action == "batch":
        ops = payload.get("operations") or []
        default_target = payload.get("target")
    else:
        ops = [payload]
        default_target = payload.get("target")
    out = []
    for i, op in enumerate(ops):
        if not isinstance(op, dict):
            continue
        a = op.get("action", "")
        target = op.get("target") or default_target or "memory"
        e: dict[str, Any] = {"index": i, "action": a, "target": target,
                            "destructive": a in ("remove", "replace")}
        content = op.get("content") or op.get("new_text") or ""
        old_text = op.get("old_text") or ""
        matched = op.get("matched_entry")
        if a == "add":
            e["content"] = content
        elif a in ("patch", "replace"):
            e["old_text"] = old_text
            e["content"] = content
            e["matched_entry"] = matched
            if matched:
                if a == "replace":
                    e["entry_after"] = content
                elif old_text and old_text in matched:
                    e["entry_after"] = matched.replace(old_text, content, 1)
            else:
                e["unpinned"] = True
        elif a == "remove":
            e["old_text"] = old_text
            e["matched_entry"] = matched
            if not matched:
                e["unpinned"] = True
        field = _editable_field("memory", op)
        if field:
            e["editable"] = True
            e["edit_field"] = field
            e["edit_value"] = op.get(field) or ""
        out.append(e)
    return out


def _skill_ops(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Per-op gists + diffs for a staged skill write. Reuses the core renderer
    (same matcher the approve path runs), folding each op into the staged view
    so op i diffs against ops 1..i-1 exactly like /skills diff."""
    wa = _wa()
    action = payload.get("action")
    if action == "batch":
        ops = payload.get("operations") or []
    else:
        ops = [payload]
    default_name = payload.get("name") or ""
    staged: dict[str, dict[str, str]] = {}
    created: dict[str, int] = {}
    out = []
    for i, op in enumerate(ops):
        if not isinstance(op, dict):
            continue
        a = op.get("action", "")
        name = op.get("name") or default_name
        gist = wa.skill_gist(a, name, content=op.get("content") or "",
                             file_path=op.get("file_path") or "",
                             old_string=op.get("old_string") or "",
                             new_string=op.get("new_string") or "")
        try:
            diff = wa.skill_pending_diff({"payload": {**op, "name": name}}, staged)
        except Exception as e:  # a preview failure must not hide the record
            diff = f"(diff unavailable: {e})"
        # A content-only patch is a batchable full rewrite, but the core preview only
        # renders old_string/new_string patches and would show a misleading error.
        # Render this shape locally (display only; the apply path stays 100% core).
        full_rewrite = a == "patch" and bool(op.get("content")) and not op.get("old_string")
        if full_rewrite:
            try:
                label = op.get("file_path") or "SKILL.md"
                base = wa._staged_base(name, label, staged)
                new = op.get("content") or ""
                diff = "".join(difflib.unified_diff(
                    base.splitlines(keepends=True), new.splitlines(keepends=True),
                    fromfile=f"a/{label}", tofile=f"b/{label}")) or "(no textual change)"
                adds = sum(1 for ln in diff.splitlines() if ln.startswith("+") and not ln.startswith("+++"))
                dels = sum(1 for ln in diff.splitlines() if ln.startswith("-") and not ln.startswith("---"))
                gist = f"rewrite '{name}' {label} (+{adds}/-{dels} lines)"
            except Exception:
                logger.debug("full-rewrite preview failed", exc_info=True)
        e: dict[str, Any] = {
            "index": i, "action": a, "name": name,
            "file_path": op.get("file_path") or ("SKILL.md" if a in ("create", "edit") else ""),
            "gist": gist, "diff": diff,
            "destructive": a in ("delete", "remove_file"),
        }
        if a != "create" and name in created:
            e["depends_on"] = created[name]
        if a == "create":
            created[name] = i
        field = _editable_field("skills", op)
        if field:
            e["editable"] = True
            e["edit_field"] = field
            e["edit_value"] = op.get(field) or ""
        out.append(e)
        try:
            wa._fold_staged(staged, a, name, op)
            if full_rewrite:
                label = op.get("file_path") or "SKILL.md"
                staged.setdefault(name, {})[label] = op.get("content") or ""
        except Exception:
            logger.debug("staged fold failed for op %s", i, exc_info=True)
    return out


def _memory_drift(payload: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Preflight a staged memory write against the live store: per-op drift
    (pinned entry changed / target gone) plus a character-budget projection.
    Hints for display and rebase only; the core still validates on apply."""
    store = _store()
    raw = payload.get("operations") if payload.get("action") == "batch" else [payload]
    raw = raw or []
    default_target = payload.get("target")
    entries = {t: list(store._entries_for(t)) for t in ("memory", "user")}
    info: list[dict[str, Any]] = []
    delta = {"memory": 0, "user": 0}
    for op in raw:
        if not isinstance(op, dict):
            info.append({})
            continue
        a = op.get("action", "")
        target = op.get("target") or default_target or "memory"
        cur = entries.get(target, [])
        d: dict[str, Any] = {}
        matched = op.get("matched_entry") or ""
        old_text = op.get("old_text") or ""
        content = op.get("content") or op.get("new_text") or ""
        if a in ("patch", "replace", "remove") and matched and matched not in cur:
            suggest = None
            if a == "remove":
                if old_text and old_text in cur:
                    suggest = old_text
            elif old_text:
                suggest = next((c for c in cur if old_text in c), None)
            if suggest is not None:
                d["drift"] = "changed"
                d["suggest"] = suggest
            else:
                d["drift"] = "gone"
        if a == "add":
            delta[target] = delta.get(target, 0) + len(content) + 1
        elif a == "remove":
            base = matched if matched in cur else (d.get("suggest") or "")
            if base:
                delta[target] = delta.get(target, 0) - len(base) - 1
        elif a == "replace":
            base = matched if matched in cur else (d.get("suggest") or "")
            delta[target] = delta.get(target, 0) + len(content) - (len(base) + 1 if base else 0)
        elif a == "patch":
            delta[target] = delta.get(target, 0) + len(content) - len(old_text)
        info.append(d)
    budget: dict[str, Any] = {}
    for t in ("memory", "user"):
        chars = store._char_count(t)
        limit = store._char_limit(t)
        projected = chars + delta.get(t, 0)
        budget[t] = {"chars": chars, "limit": limit, "headroom": limit - chars,
                     "projected": projected, "over": projected > limit}
    return info, budget


def _pending_record(rec: dict[str, Any]) -> dict[str, Any]:
    subsystem = rec.get("subsystem", "")
    payload = rec.get("payload") or {}
    ops = _memory_ops(payload) if subsystem == "memory" else _skill_ops(payload)
    extra: dict[str, Any] = {}
    if subsystem == "memory":
        info, budget = _memory_drift(payload)
        for o, d in zip(ops, info):
            o.update(d)
        extra = {
            "drifted": any(o.get("drift") for o in ops),
            "over_budget": any(b["over"] for b in budget.values()),
            "budget": budget,
        }
    return {
        "id": rec.get("id"), "subsystem": subsystem,
        "action": payload.get("action", rec.get("action", "")),
        "summary": rec.get("summary", ""), "origin": rec.get("origin", "foreground"),
        "created_at": rec.get("created_at", 0),
        "ops": ops, "op_count": len(ops),
        "destructive": any(o.get("destructive") for o in ops),
        "unpinned": any(o.get("unpinned") for o in ops),
        "edited_at": rec.get("edited_at", 0),
        "edit_count": rec.get("edit_count", 0),
        **extra,
    }


def _filter_payload(payload: dict[str, Any], ops: Optional[list[int]], subsystem: str) -> tuple[Optional[dict], Optional[str]]:
    """Apply an op selection to a staged payload. Batches stay batches (the core
    applier is atomic with rollback); a filtered skill batch may not mix delete."""
    if ops is None:
        return payload, None
    if payload.get("action") != "batch":
        if ops == [0]:
            return payload, None
        return None, "single-operation write: select its only op or none"
    operations = payload.get("operations") or []
    idx = sorted({int(i) for i in ops})
    if not idx:
        return None, "no operations selected"
    if any(i < 0 or i >= len(operations) for i in idx):
        return None, "operation index out of range"
    chosen = [operations[i] for i in idx]
    if subsystem == "skills" and any(o.get("action") == "delete" for o in chosen) and len(chosen) > 1:
        return None, "delete must be the only selected operation"
    return {**payload, "operations": chosen}, None


def _changed_entries(result: dict, kind: str) -> list[str]:
    try:
        from hermes_cli.write_approval_commands import _changed_entries as ce
        return ce(result, kind)
    except Exception:
        return []


def _apply_approve(rec: dict[str, Any], ops: Optional[list[int]]) -> dict[str, Any]:
    subsystem = rec.get("subsystem", "")
    wa = _wa()
    payload, err = _filter_payload(rec.get("payload") or {}, ops, subsystem)
    if err:
        return {"id": rec["id"], "ok": False, "error": err}
    partial = ops is not None and payload.get("action") == "batch" and \
        len(payload.get("operations") or []) != len((rec.get("payload") or {}).get("operations") or [])
    if subsystem == "memory":
        from tools.memory_tool import apply_memory_pending
        store = _store()
        before = {t: list(store._entries_for(t)) for t in ("memory", "user")}
        result = apply_memory_pending(payload, store)
        if not result.get("success"):
            return {"id": rec["id"], "ok": False, "error": result.get("error", "apply failed")}
        wa.discard_pending(subsystem, rec["id"])
        after = {t: list(store._entries_for(t)) for t in ("memory", "user")}
        _journal_append({
            "actor": "user-gui", "decision": "approve", "subsystem": "memory",
            "action": "approve", "subject": payload.get("target") or "memory",
            "summary": rec.get("summary", ""), "pending_id": rec["id"],
            "origin": rec.get("origin", "foreground"), "partial": partial,
            "before": before, "after": after,
        })
        return {"id": rec["id"], "ok": True, "subsystem": "memory",
                "replaced": _changed_entries(result, "replaced"),
                "patched": _changed_entries(result, "patched"),
                "removed": _changed_entries(result, "removed")}
    from tools.skill_manager_tool import apply_skill_pending
    raw = apply_skill_pending(payload, origin=rec.get("origin", "foreground"))
    try:
        result = json.loads(raw)
    except ValueError:
        result = {"success": False, "error": str(raw)[:400]}
    if not result.get("success"):
        return {"id": rec["id"], "ok": False, "error": result.get("error", "apply failed")}
    wa.discard_pending(subsystem, rec["id"])
    names = sorted({o.get("name") or payload.get("name") or "" for o in (payload.get("operations") or [payload])})
    _journal_append({
        "actor": "user-gui", "decision": "approve", "subsystem": "skills",
        "action": "approve", "subject": ", ".join(n for n in names if n),
        "summary": rec.get("summary", ""), "pending_id": rec["id"],
        "origin": rec.get("origin", "foreground"), "partial": partial,
        "ops": [{"action": o.get("action"), "name": o.get("name") or payload.get("name"),
                 "file_path": o.get("file_path")} for o in (payload.get("operations") or [payload])],
    })
    return {"id": rec["id"], "ok": True, "subsystem": "skills", "result": result}


# --------------------------------------------------------------------------- models

class Decision(BaseModel):
    id: str
    subsystem: str
    decision: str  # approve | reject
    ops: Optional[list[int]] = None


class DecideBody(BaseModel):
    decisions: list[Decision]


class PendingEdit(BaseModel):
    id: str
    subsystem: str
    index: int
    content: str


class MemoryEdit(BaseModel):
    target: str
    base_sha: str
    action: str  # add | replace | remove
    content: Optional[str] = None
    entry_index: Optional[int] = None


class SkillEdit(BaseModel):
    name: str
    file_path: str = "SKILL.md"
    content: str
    base_sha: str


class SkillCreate(BaseModel):
    name: str
    category: Optional[str] = None
    content: str


class SkillName(BaseModel):
    name: str


class GateBody(BaseModel):
    subsystem: str  # memory | skills | background_review
    enabled: bool


class RestoreBody(BaseModel):
    source: str  # journal | ledger
    id: str
    force: bool = False


# --------------------------------------------------------------------------- routes

@router.get("/overview")
@_endpoint
def overview():
    wa = _wa()
    store = _store()
    from hermes_cli.config import cfg_get, load_config_readonly
    cfg = load_config_readonly()
    skills = _skill_index(include_archived=True, with_files=False)
    active = [s for s in skills if not s["archived"]]
    return {
        "ok": True, "version": VERSION, "profile": _profile_name(),
        "gates": {"memory": wa.write_approval_enabled("memory"),
                  "skills": wa.write_approval_enabled("skills")},
        "background_review": bool(cfg_get(cfg, "auxiliary", "background_review", "enabled", default=True)),
        "pending": {"memory": wa.pending_count("memory"), "skills": wa.pending_count("skills")},
        "memory": {t: _target_state(store, t) for t in ("memory", "user")},
        "skills": {"active": len(active),
                   "archived": len(skills) - len(active),
                   "agent_created": sum(1 for s in active if s.get("created_by") in ("agent", "learn"))},
    }


@router.get("/pending")
@_endpoint
def pending(subsystem: str = Query("all")):
    wa = _wa()
    subs = ("memory", "skills") if subsystem == "all" else (subsystem,)
    records = []
    for s in subs:
        if s not in ("memory", "skills"):
            continue
        records.extend(_pending_record(r) for r in wa.list_pending(s))
    records.sort(key=lambda r: r.get("created_at", 0))
    return {"ok": True, "records": records}


@router.post("/pending/decide")
@_endpoint
def decide(body: DecideBody):
    wa = _wa()
    results = []
    for d in body.decisions:
        if d.subsystem not in ("memory", "skills") or d.decision not in ("approve", "reject"):
            results.append({"id": d.id, "ok": False, "error": "invalid decision"})
            continue
        rec = wa.get_pending(d.subsystem, d.id)
        if rec is None:
            results.append({"id": d.id, "ok": False, "error": "not_found"})
            continue
        if d.decision == "reject":
            wa.discard_pending(d.subsystem, d.id)
            _journal_append({
                "actor": "user-gui", "decision": "reject", "subsystem": d.subsystem,
                "action": "reject", "subject": rec.get("summary", "")[:80],
                "summary": rec.get("summary", ""), "pending_id": d.id,
                "origin": rec.get("origin", "foreground"),
            })
            results.append({"id": d.id, "ok": True, "decision": "reject"})
            continue
        results.append(_apply_approve(rec, d.ops))
    return {"ok": True, "results": results}


@router.post("/pending/edit")
@_endpoint
def pending_edit(body: PendingEdit):
    """Amend a staged write in place (git-style staging edit). Keeps the record
    id, rewrites only the amendable text field, and journals the amendment."""
    wa = _wa()
    if body.subsystem not in ("memory", "skills"):
        return {"ok": False, "error": "invalid subsystem"}
    if len(body.content) > _TEXT_LIMIT:
        return {"ok": False, "error": "content too large"}
    rec = wa.get_pending(body.subsystem, body.id)
    if rec is None:
        return {"ok": False, "error": "not_found"}
    payload = rec.get("payload") or {}
    ops = payload.get("operations") if payload.get("action") == "batch" else [payload]
    ops = ops or []
    if not (0 <= body.index < len(ops)) or not isinstance(ops[body.index], dict):
        return {"ok": False, "error": "invalid op index"}
    op = ops[body.index]
    field = _editable_field(body.subsystem, op)
    if not field:
        return {"ok": False, "error": "op not editable"}
    if body.subsystem == "skills":
        label = op.get("file_path") or ("SKILL.md" if op.get("action") in ("create", "edit") else "")
        if label == "SKILL.md":
            err = _frontmatter_error(body.content)
            if err:
                return {"ok": False, "error": err}
    op[field] = body.content
    rec["edited_at"] = datetime.now(timezone.utc).timestamp()
    rec["edit_count"] = int(rec.get("edit_count", 0)) + 1
    path = wa._pending_path(body.subsystem, body.id)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)
    _journal_append({
        "actor": "user-gui", "subsystem": body.subsystem, "action": "edit-pending",
        "subject": rec.get("summary", "")[:80], "summary": rec.get("summary", ""),
        "pending_id": body.id, "op_index": body.index,
        "origin": rec.get("origin", "foreground"),
    })
    return {"ok": True, "id": body.id, "index": body.index}


class RebaseBody(BaseModel):
    id: str
    subsystem: str = "memory"
    drop_gone_removes: bool = True


@router.post("/pending/rebase")
@_endpoint
def pending_rebase(body: RebaseBody):
    """Re-pin drifted memory ops onto the live entries (git-style rebase of the
    staging area). A changed pin moves to the current entry that still contains
    the patched span; a remove whose target already vanished is dropped only
    with explicit consent. Ops that cannot be re-pinned are left for edit or
    reject, and the record keeps its id."""
    if body.subsystem != "memory":
        return {"ok": False, "error": "rebase supports memory only"}
    wa = _wa()
    rec = wa.get_pending("memory", body.id)
    if rec is None:
        return {"ok": False, "error": "not_found"}
    payload = rec.get("payload") or {}
    info, _ = _memory_drift(payload)
    raw = payload.get("operations") if payload.get("action") == "batch" else [payload]
    raw = raw or []
    rebased: list[int] = []
    dropped: list[int] = []
    unfixable: list[int] = []
    keep: list[Any] = []
    for i, op in enumerate(raw):
        d = info[i] if i < len(info) else {}
        if not isinstance(op, dict):
            keep.append(op)
            continue
        if d.get("drift") == "changed":
            sug = d["suggest"]
            op["matched_entry"] = sug
            if op.get("action") == "replace":
                op["old_text"] = sug
            rebased.append(i)
            keep.append(op)
        elif d.get("drift") == "gone" and op.get("action") == "remove" and body.drop_gone_removes:
            dropped.append(i)
        else:
            if d.get("drift") == "gone":
                unfixable.append(i)
            keep.append(op)
    if not rebased and not dropped:
        return {"ok": False, "error": "nothing to rebase", "unfixable": unfixable}
    if payload.get("action") == "batch":
        payload["operations"] = keep
    elif keep:
        rec["payload"] = keep[0]
    rec["edited_at"] = datetime.now(timezone.utc).timestamp()
    rec["edit_count"] = int(rec.get("edit_count", 0)) + 1
    path = wa._pending_path("memory", body.id)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)
    _journal_append({
        "actor": "user-gui", "subsystem": "memory", "action": "rebase-pending",
        "subject": rec.get("summary", "")[:80], "summary": rec.get("summary", ""),
        "pending_id": body.id, "rebased": rebased, "dropped": dropped,
        "unfixable": unfixable, "origin": rec.get("origin", "foreground"),
    })
    return {"ok": True, "id": body.id, "rebased": rebased, "dropped": dropped, "unfixable": unfixable}


@router.get("/memory")
@_endpoint
def memory():
    store = _store()
    return {"ok": True, "targets": {t: _target_state(store, t) for t in ("memory", "user")}}


@router.post("/memory/edit")
@_endpoint
def memory_edit(body: MemoryEdit):
    if body.target not in ("memory", "user"):
        return {"ok": False, "error": "invalid target"}
    if body.action not in ("add", "replace", "remove"):
        return {"ok": False, "error": "invalid action"}
    store = _store()
    path = store._path_for(body.target)
    if _sha(path) != body.base_sha:
        return {"ok": False, "error": "changed_on_disk"}
    before = list(store._entries_for(body.target))
    entries = before
    if body.action == "add":
        result = store.add(body.target, body.content or "")
    else:
        idx = body.entry_index
        if idx is None or idx < 0 or idx >= len(entries):
            return {"ok": False, "error": "invalid entry index"}
        old = entries[idx]
        if body.action == "replace":
            result = store.replace(body.target, old_text=old, new_content=body.content or "")
        else:
            result = store.remove(body.target, old_text=old)
    if not result.get("success"):
        return {"ok": False, "error": result.get("error", "edit failed"), "result": result}
    after = list(store._entries_for(body.target))
    _journal_append({
        "actor": "user-gui", "subsystem": "memory", "action": body.action,
        "subject": body.target, "summary": (body.content or entries[body.entry_index] if body.action != "add" else body.content or "")[:120],
        "before": before, "after": after,
    })
    return {"ok": True, "target": _target_state(store, body.target), "result": result}


@router.get("/skills")
@_endpoint
def skills(archived: int = Query(0)):
    return {"ok": True, "skills": _skill_index(include_archived=bool(archived))}


@router.get("/skills/file")
@_endpoint
def skill_file(name: str = Query(...), path: str = Query("SKILL.md")):
    p, err = _safe_skill_file(name, path)
    if err:
        return {"ok": False, "error": err}
    if not p.exists():
        return {"ok": True, "exists": False, "content": "", "sha": _sha_bytes(b""), "path": path}
    if p.suffix.lower() not in _TEXT_SUFFIXES:
        return {"ok": False, "error": "binary", "path": path}
    text = _read_text(p)
    if text is None:
        return {"ok": False, "error": "binary_or_too_large", "path": path}
    return {"ok": True, "exists": True, "content": text, "sha": _sha(p),
            "size": p.stat().st_size, "path": path}


@router.post("/skills/edit")
@_endpoint
def skill_edit(body: SkillEdit):
    p, err = _safe_skill_file(body.name, body.file_path)
    if err:
        return {"ok": False, "error": err}
    if _sha(p) != body.base_sha:
        return {"ok": False, "error": "changed_on_disk"}
    if body.file_path == "SKILL.md":
        payload = {"action": "edit", "name": body.name, "content": body.content}
    else:
        payload = {"action": "write_file", "name": body.name,
                   "file_path": body.file_path, "file_content": body.content}
    from tools.skill_manager_tool import apply_skill_pending
    result = json.loads(apply_skill_pending(payload, origin="foreground"))
    if not result.get("success"):
        return {"ok": False, "error": result.get("error", "edit failed"), "result": result}
    _journal_append({
        "actor": "user-gui", "subsystem": "skills", "action": "edit",
        "subject": body.name, "summary": body.file_path,
        "ops": [{"action": payload["action"], "name": body.name, "file_path": body.file_path}],
    })
    return {"ok": True, "sha": _sha(p), "result": result}


@router.post("/skills/create")
@_endpoint
def skill_create(body: SkillCreate):
    from tools.skill_manager_tool import apply_skill_pending
    payload = {"action": "create", "name": body.name, "content": body.content,
               "category": body.category or None}
    result = json.loads(apply_skill_pending(payload, origin="foreground"))
    if not result.get("success"):
        return {"ok": False, "error": result.get("error", "create failed"), "result": result}
    _journal_append({"actor": "user-gui", "subsystem": "skills", "action": "create",
                     "subject": body.name, "summary": body.category or ""})
    return {"ok": True, "result": result}


@router.post("/skills/archive")
@_endpoint
def skill_archive(body: SkillName):
    from tools.skill_usage import archive_skill
    ok, msg = archive_skill(body.name)
    if ok:
        _journal_append({"actor": "user-gui", "subsystem": "skills", "action": "archive",
                         "subject": body.name, "summary": msg})
    return {"ok": ok, "error": None if ok else msg, "message": msg}


@router.post("/skills/restore")
@_endpoint
def skill_restore(body: SkillName):
    from tools.skill_usage import restore_skill
    ok, msg = restore_skill(body.name)
    if ok:
        _journal_append({"actor": "user-gui", "subsystem": "skills", "action": "restore",
                         "subject": body.name, "summary": msg})
    return {"ok": ok, "error": None if ok else msg, "message": msg}


@router.post("/skills/delete")
@_endpoint
def skill_delete(body: SkillName):
    from tools.skill_manager_tool import apply_skill_pending
    result = json.loads(apply_skill_pending({"action": "delete", "name": body.name}, origin="foreground"))
    if not result.get("success"):
        return {"ok": False, "error": result.get("error", "delete failed"), "result": result}
    _journal_append({"actor": "user-gui", "subsystem": "skills", "action": "delete",
                     "subject": body.name, "summary": "hard delete from board"})
    return {"ok": True, "result": result}


def _ledger_rows(limit: int = 400) -> list[dict[str, Any]]:
    from tools import skill_ledger
    p = skill_ledger.ledger_path()
    if not p.exists():
        return []
    try:
        lines = p.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    out = []
    for line in lines[-limit:]:
        try:
            rec = json.loads(line)
            if isinstance(rec, dict):
                out.append(rec)
        except ValueError:
            continue
    return out


@router.get("/history")
@_endpoint
def history(subsystem: str = Query("all"), q: str = Query(""), limit: int = Query(150)):
    rows: list[dict[str, Any]] = []
    if subsystem in ("all", "skills"):
        for e in _ledger_rows():
            rows.append({
                "source": "ledger", "id": e.get("id"), "ts": e.get("ts"),
                "subsystem": "skills", "actor": e.get("actor", ""),
                "action": e.get("action", ""), "subject": e.get("skill", ""),
                "summary": f"{e.get('action', '')} {e.get('skill', '')}".strip(),
                "files_before": len(e.get("before") or []), "files_after": len(e.get("after") or []),
                "restorable": bool(e.get("before")) and e.get("action") != "pre-rollback",
            })
    for e in _journal_read():
        if subsystem != "all" and e.get("subsystem") != subsystem:
            continue
        rows.append({
            "source": "journal", "id": e.get("id"), "ts": e.get("ts"),
            "subsystem": e.get("subsystem", ""), "actor": e.get("actor", ""),
            "action": e.get("action", ""), "subject": e.get("subject", ""),
            "summary": e.get("summary", ""),
            "restorable": (e.get("subsystem") == "memory" and e.get("before") is not None
                           and e.get("action") in ("edit", "add", "remove", "approve", "restore")),
        })
    if q:
        needle = q.lower()
        rows = [r for r in rows if needle in (r.get("subject", "") + " " + r.get("summary", "")).lower()]
    rows.sort(key=lambda r: r.get("ts") or "", reverse=True)
    return {"ok": True, "rows": rows[: max(1, min(limit, 500))]}


def _unified(before: str, after: str, label: str) -> str:
    return "".join(difflib.unified_diff(
        before.splitlines(keepends=True), after.splitlines(keepends=True),
        fromfile=f"a/{label}", tofile=f"b/{label}", n=3))


def _path_label(path: str) -> str:
    try:
        return Path(path).relative_to(_home()).as_posix()
    except ValueError:
        return Path(path).name


@router.get("/history/diff")
@_endpoint
def history_diff(source: str = Query(...), id: str = Query(...)):
    if source == "ledger":
        from tools import skill_ledger
        entry = next((e for e in _ledger_rows(limit=100000) if e.get("id") == id), None)
        if entry is None:
            return {"ok": False, "error": "not_found"}
        before = {f["path"]: f.get("sha256") for f in entry.get("before") or []}
        after = {f["path"]: f.get("sha256") for f in entry.get("after") or []}
        files, diffs = [], []
        for path in sorted(set(before) | set(after)):
            b = skill_ledger.read_blob(before[path]) if path in before and before[path] else None
            a = skill_ledger.read_blob(after[path]) if path in after and after[path] else None
            bt = b.decode("utf-8", errors="replace") if b is not None else ""
            at = a.decode("utf-8", errors="replace") if a is not None else ""
            label = _path_label(path)
            files.append({"path": label, "before": bt, "after": at})
            diffs.append(_unified(bt, at, label))
        return {"ok": True, "kind": "skill", "subject": entry.get("skill", ""),
                "files": files, "diff": "\n".join(d for d in diffs if d) or "(no textual change)",
                "restorable": bool(before) and entry.get("action") != "pre-rollback"}
    entry = next((e for e in _journal_read() if e.get("id") == id), None)
    if entry is None:
        return {"ok": False, "error": "not_found"}
    if entry.get("subsystem") == "memory" and entry.get("before") is not None:
        from tools.memory_tool_store import ENTRY_DELIMITER
        target = entry.get("subject") or "memory"
        label = "USER.md" if target == "user" else "MEMORY.md"
        bt = ENTRY_DELIMITER.join(entry.get("before") or [])
        at = ENTRY_DELIMITER.join(entry.get("after") or [])
        return {"ok": True, "kind": "memory", "subject": target,
                "files": [{"path": label, "before": bt, "after": at}],
                "diff": _unified(bt, at, label) or "(no textual change)",
                "restorable": entry.get("action") in ("edit", "add", "remove", "approve", "restore")}
    ops = entry.get("ops") or []
    text = "\n".join(f"{o.get('action', '')} {o.get('name', '')} {o.get('file_path') or ''}".strip() for o in ops)
    return {"ok": True, "kind": "decision", "subject": entry.get("subject", ""),
            "files": [], "diff": text or entry.get("summary", ""),
            "restorable": False}


@router.post("/history/restore")
@_endpoint
def history_restore(body: RestoreBody):
    if body.source == "journal":
        entry = next((e for e in _journal_read() if e.get("id") == body.id), None)
        if entry is None:
            return {"ok": False, "error": "not_found"}
        if entry.get("subsystem") != "memory" or entry.get("before") is None:
            return {"ok": False, "error": "not_restorable"}
        target = entry.get("subject") or "memory"
        store = _store()
        current = list(store._entries_for(target))
        after = entry.get("after")
        if after is not None and current != after and not body.force:
            return {"ok": False, "error": "changed_since",
                    "message": "memory changed after this record; restore would overwrite newer content"}
        before = entry.get("before") or []
        removes = [{"action": "remove", "old_text": e} for e in current if e not in before]
        adds = [{"action": "add", "content": e} for e in before if e not in current]
        ops = removes + adds
        if not ops:
            return {"ok": True, "message": "already at this state"}
        result = store.apply_batch(target, ops)
        if not result.get("success"):
            return {"ok": False, "error": result.get("error", "restore failed")}
        restored = list(store._entries_for(target))
        _journal_append({"actor": "user-gui", "subsystem": "memory", "action": "restore",
                         "subject": target, "summary": f"restore to {body.id}",
                         "before": current, "after": restored, "restored_from": body.id})
        return {"ok": True, "target": _target_state(store, target)}
    # ledger: rewrite the skill package back to its before state, atomically
    entry = next((e for e in _ledger_rows(limit=100000) if e.get("id") == body.id), None)
    if entry is None:
        return {"ok": False, "error": "not_found"}
    skill = entry.get("skill", "")
    d = _find_skill_dir(skill)
    if d is None:
        return {"ok": False, "error": "skill_not_found",
                "message": f"skill '{skill}' no longer exists in this profile"}
    from tools import skill_ledger
    before = {f["path"]: f.get("sha256") for f in entry.get("before") or []}
    after = {f["path"]: f.get("sha256") for f in entry.get("after") or []}
    if not before:
        return {"ok": False, "error": "not_restorable"}
    if not body.force:
        for path, sha in after.items():
            p = Path(path)
            if p.exists() and _sha(p) != sha:
                return {"ok": False, "error": "changed_since",
                        "message": f"{_path_label(path)} changed after this record"}
        for path in before:
            if path not in after and Path(path).exists():
                return {"ok": False, "error": "changed_since",
                        "message": f"{_path_label(path)} was recreated after this record"}
    ops, skipped = [], []
    for path, sha in before.items():
        p = Path(path)
        try:
            rel = p.resolve().relative_to(d.resolve()).as_posix()
        except ValueError:
            skipped.append(_path_label(path))
            continue
        data = skill_ledger.read_blob(sha) if sha else None
        if data is None:
            skipped.append(_path_label(path))
            continue
        content = data.decode("utf-8", errors="replace")
        if rel == "SKILL.md":
            # batchable full rewrite (batch ops allow create/patch/write_file/remove_file, not edit)
            ops.append({"action": "patch", "name": skill, "content": content})
        else:
            ops.append({"action": "write_file", "name": skill, "file_path": rel, "file_content": content})
    for path in after:
        if path in before:
            continue
        p = Path(path)
        try:
            rel = p.resolve().relative_to(d.resolve()).as_posix()
        except ValueError:
            continue
        if p.exists():
            ops.append({"action": "remove_file", "name": skill, "file_path": rel})
    if not ops:
        return {"ok": False, "error": "nothing_to_restore", "skipped": skipped}
    from tools.skill_manager_tool import apply_skill_pending
    result = json.loads(apply_skill_pending({"action": "batch", "operations": ops}, origin="foreground"))
    if not result.get("success"):
        return {"ok": False, "error": result.get("error", "restore failed"), "skipped": skipped}
    _journal_append({"actor": "user-gui", "subsystem": "skills", "action": "restore",
                     "subject": skill, "summary": f"restore to ledger {body.id}",
                     "restored_from": body.id, "skipped": skipped})
    return {"ok": True, "result": result, "skipped": skipped}


@router.post("/gates")
@_endpoint
def gates(body: GateBody):
    key = {"memory": "memory.write_approval",
           "skills": "skills.write_approval",
           "background_review": "auxiliary.background_review.enabled"}.get(body.subsystem)
    if key is None:
        return {"ok": False, "error": "invalid subsystem"}
    from hermes_cli.config import get_config_path
    from hermes_cli.config_store import ConfigStore
    ConfigStore.for_path(get_config_path()).patch_keys(set_keys={key: bool(body.enabled)})
    _journal_append({"actor": "user-gui", "subsystem": body.subsystem, "action": "gate",
                     "subject": key, "summary": f"{key} = {bool(body.enabled)}"})
    return {"ok": True, "key": key, "enabled": bool(body.enabled)}