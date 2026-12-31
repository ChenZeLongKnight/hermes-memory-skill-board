"""Memory & Skill Board — backend API, mounted at /api/plugins/memory-skill-board/.

Catalog-review compliant surface (v0.6.0):

  * ZERO private Hermes imports except ONE disclosed store binding: the
    published memory dispatch contract requires the caller to inject a live
    MemoryStore, and the public list has no store factory, so _store() uses
    the core loader (the same one the gateway slash handlers use). Every
    other read is a plain data-file read (memory files, skill packages, the
    pending queue JSON, the core skill ledger and its blobs).
  * Approval decisions stay on Hermes surfaces: the queue is inspected
    read-only and the board hands out the exact /memory and /skills slash
    commands. No decide / edit-pending / rebase endpoints, no queue writes.
  * Allowable edits go through the published tool registry: dispatch("memory")
    and dispatch("skill_manage"), i.e. the same gated write path the agent
    uses. Gate on -> the write is staged for the user to decide on a Hermes
    surface; gate off -> applied. Every edit freezes its edit-base hash and
    refuses when the file changed since review.
  * History restore rebuilds typed per-target snapshots (per memory entry,
    per skill file) and refuses incompatible records: any drift between the
    recorded after-state and the live state aborts the restore. No force.

Profile isolation: the gateway scopes every request to the acting profile,
so get_hermes_home() inside a handler is that profile's home.
"""

from __future__ import annotations

import difflib
import hashlib
import io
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
VERSION = "0.6.3"

_JOURNAL_LOCK = threading.Lock()
_MAX_JOURNAL_BYTES = 2 * 1024 * 1024
_JOURNAL_KEEP = 1000
_TEXT_LIMIT = 1024 * 1024
_MAX_FILES_PER_SKILL = 400
_ENTRY_DELIMITER = "\n§\n"  # data format of MEMORY.md / USER.md (read, not imported)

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


def _cfg() -> dict:
    from hermes_cli.config import load_config_readonly
    try:
        cfg = load_config_readonly()
        return cfg if isinstance(cfg, dict) else {}
    except Exception:
        return {}


def _cfg_get(cfg: dict, *keys: str, default: Any = None) -> Any:
    from hermes_cli.config import cfg_get
    try:
        return cfg_get(cfg, *keys, default=default)
    except Exception:
        return default


def _truthy(value: Any, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in ("1", "true", "yes", "on", "enabled")


def _store():
    """The single disclosed private reference (see catalog PR reply): the
    published ``memory`` dispatch contract takes the live store as a caller
    kwarg and the public API list exposes no store factory. This is the same
    loader the gateway slash handlers bind. No approval state is touched."""
    from tools.memory_tool import load_on_disk_store
    return load_on_disk_store()


def _dispatch(tool: str, args: dict, **kwargs) -> dict:
    """Published write surface: the tool registry dispatches the built-in
    gated tool exactly as the agent would. Returns the parsed tool result."""
    from tools.registry import registry
    raw = registry.dispatch(tool, args, **kwargs)
    if isinstance(raw, dict):
        return raw
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {"success": False, "error": str(raw)[:400]}
    except (ValueError, TypeError):
        return {"success": False, "error": str(raw)[:400]}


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
    """Append-only edit/restore journal. Best effort: a journal failure never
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


def _frontmatter_error(content: str) -> Optional[str]:
    """Pre-check a SKILL.md rewrite with the published YAML helper so a broken
    draft is fixable in the editor. The core still validates on apply/stage."""
    if not content.startswith("---"):
        return "SKILL.md must start with a --- frontmatter block"
    end = content.find("\n---", 3)
    if end == -1:
        return "unterminated frontmatter block"
    try:
        from hermes_yaml import safe_load
        data = safe_load(content[3:end])
    except Exception as e:  # noqa: BLE001
        return f"frontmatter YAML invalid: {e}"
    if not isinstance(data, dict):
        return "frontmatter must be a mapping"
    if not str(data.get("name") or "").strip():
        return "frontmatter needs a name"
    if not str(data.get("description") or "").strip():
        return "frontmatter needs a description"
    return None


# --------------------------------------------------------------------------- memory data reads

def _memory_path(target: str) -> Path:
    return _home() / "memories" / ("USER.md" if target == "user" else "MEMORY.md")


def _memory_entries(target: str) -> list[str]:
    text = (_read_text(_memory_path(target)) or "").replace("\r\n", "\n")
    if not text:
        return []
    return [e for e in text.split(_ENTRY_DELIMITER) if e != ""]


def _memory_state(target: str) -> dict[str, Any]:
    cfg = _cfg()
    path = _memory_path(target)
    entries = _memory_entries(target)
    limit = int(_cfg_get(cfg, "memory", "user_char_limit" if target == "user" else "memory_char_limit",
                         default=1375 if target == "user" else 2200) or (1375 if target == "user" else 2200))
    enabled = _truthy(_cfg_get(cfg, "memory", "user_profile_enabled" if target == "user" else "memory_enabled",
                               default=True), default=True)
    return {
        "target": target,
        "filename": path.name,
        "entries": entries,
        "chars": len(_ENTRY_DELIMITER.join(entries)),
        "limit": limit,
        "enabled": enabled,
        "sha": _sha(path),
    }


# --------------------------------------------------------------------------- skill data reads

def _skill_index(include_archived: bool = False, with_files: bool = True) -> list[dict[str, Any]]:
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


# --------------------------------------------------------------------------- pending queue (read-only)

def _queue_dir(subsystem: str) -> Path:
    return _home() / "pending" / subsystem


_PENDING_ID_RE = re.compile(r"[0-9a-f]{8}")


def _queue_records(subsystem: str) -> list[dict[str, Any]]:
    """The records the core itself would list (approval.write_approval.list_pending):
    the file stem must be a core pending id and the record id must equal it. Anything
    else is skipped, so no id from outside the core's id space can reach a command."""
    d = _queue_dir(subsystem)
    if not d.exists():
        return []
    out = []
    for p in sorted(d.glob("*.json")):
        if not _PENDING_ID_RE.fullmatch(p.stem):
            continue
        try:
            rec = json.loads(p.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            continue
        if isinstance(rec, dict) and rec.get("id") == p.stem:
            out.append(rec)
    out.sort(key=lambda r: r.get("created_at", 0))
    return out


def _memory_ops(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Per-op view of a staged memory write, with the pinned entry and the
    exact text a patch/replace would leave behind. Display only."""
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
        out.append(e)
    return out


def _unified(before: str, after: str, label: str) -> str:
    return "".join(difflib.unified_diff(
        before.splitlines(keepends=True), after.splitlines(keepends=True),
        fromfile=f"a/{label}", tofile=f"b/{label}", n=3))


def _skill_ops(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Per-op gists + diffs for a staged skill write, rendered locally against
    a staged fold (op i diffs against ops 1..i-1). Display only; the board
    never applies staged writes itself."""
    action = payload.get("action")
    ops = payload.get("operations") or [] if action == "batch" else [payload]
    default_name = payload.get("name") or ""
    staged: dict[str, dict[str, str]] = {}
    created: dict[str, int] = {}
    out = []
    for i, op in enumerate(ops):
        if not isinstance(op, dict):
            continue
        a = op.get("action", "")
        name = op.get("name") or default_name
        label = op.get("file_path") or ("SKILL.md" if a in ("create", "edit", "patch") else "")
        base = staged.get(name, {}).get(label)
        if base is None:
            d = _find_skill_dir(name)
            base = (_read_text(d / label) or "") if d is not None and label else ""
        content = op.get("content") or op.get("file_content") or ""
        if a == "create":
            diff = _unified("", content, label or "SKILL.md")
            gist = f"create '{name}'"
        elif a in ("edit",) or (a == "patch" and content and not op.get("old_string")):
            diff = _unified(base, content, label) or "(no textual change)"
            adds = sum(1 for ln in diff.splitlines() if ln.startswith("+") and not ln.startswith("+++"))
            dels = sum(1 for ln in diff.splitlines() if ln.startswith("-") and not ln.startswith("---"))
            gist = f"rewrite '{name}' {label} (+{adds}/-{dels} lines)"
        elif a == "patch":
            old_s, new_s = op.get("old_string") or "", op.get("new_string") or ""
            new = base.replace(old_s, new_s) if op.get("replace_all") else base.replace(old_s, new_s, 1)
            diff = _unified(base, new, label) or "(no textual change)"
            gist = f"patch '{name}' {label}"
        elif a == "write_file":
            diff = _unified(base, content, label) or "(no textual change)"
            gist = f"write '{name}' {label}"
        elif a == "remove_file":
            diff = _unified(base, "", label) or "(no textual change)"
            gist = f"remove '{name}' {label}"
        elif a == "delete":
            diff = f"(delete whole package '{name}')"
            gist = f"delete '{name}'"
        else:
            diff = f"({a})"
            gist = f"{a} '{name}'"
        e: dict[str, Any] = {
            "index": i, "action": a, "name": name, "file_path": label,
            "gist": gist, "diff": diff,
            "destructive": a in ("delete", "remove_file"),
        }
        if a != "create" and name in created:
            e["depends_on"] = created[name]
        if a == "create":
            created[name] = i
        out.append(e)
        # fold for the next op's base (display only)
        slot = staged.setdefault(name, {})
        if a == "create":
            slot["SKILL.md"] = content
        elif a == "edit" or (a == "patch" and content and not op.get("old_string")):
            slot[label or "SKILL.md"] = content
        elif a == "patch":
            old_s, new_s = op.get("old_string") or "", op.get("new_string") or ""
            slot[label] = base.replace(old_s, new_s) if op.get("replace_all") else base.replace(old_s, new_s, 1)
        elif a == "write_file":
            slot[label] = content
        elif a == "remove_file":
            slot[label] = ""
        elif a == "delete":
            staged.pop(name, None)
    return out


def _memory_drift(payload: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Preflight a staged memory write against the live files: per-op drift
    (pinned entry changed / target gone) plus a character-budget projection.
    Informational: incompatible records should be refused on the Hermes
    surface, never rewritten by the board."""
    entries = {t: _memory_entries(t) for t in ("memory", "user")}
    raw = payload.get("operations") if payload.get("action") == "batch" else [payload]
    raw = raw or []
    default_target = payload.get("target")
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
            d["drift"] = "changed" if suggest is not None else "gone"
            if suggest is not None:
                d["suggest"] = suggest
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
        st = _memory_state(t)
        projected = st["chars"] + delta.get(t, 0)
        budget[t] = {"chars": st["chars"], "limit": st["limit"], "headroom": st["limit"] - st["chars"],
                     "projected": projected, "over": projected > st["limit"]}
    return info, budget


def _pending_record(rec: dict[str, Any], subsystem: str) -> dict[str, Any]:
    """View of one queued record. *subsystem* is the queue directory it was read
    from, never a field of the record, so the commands are built from the
    directory the core resolves the id in."""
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
    rid = rec["id"]
    commands = {
        "approve": f"/{subsystem} approve {rid}",
        "reject": f"/{subsystem} reject {rid}",
    }
    if subsystem == "skills":
        commands["diff"] = f"/skills diff {rid}"
    return {
        "id": rid, "subsystem": subsystem,
        "action": payload.get("action", rec.get("action", "")),
        "summary": rec.get("summary", ""), "origin": rec.get("origin", "foreground"),
        "created_at": rec.get("created_at", 0),
        "ops": ops, "op_count": len(ops),
        "destructive": any(o.get("destructive") for o in ops),
        "unpinned": any(o.get("unpinned") for o in ops),
        "commands": commands,
        **extra,
    }


# --------------------------------------------------------------------------- models

class MemoryEdit(BaseModel):
    target: str
    base_sha: str
    action: str  # add | replace (whole entry) | remove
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


class RestoreBody(BaseModel):
    source: str  # journal | ledger
    id: str


# --------------------------------------------------------------------------- routes

@router.get("/overview")
@_endpoint
def overview():
    cfg = _cfg()
    skills = _skill_index(include_archived=True, with_files=False)
    active = [s for s in skills if not s["archived"]]
    return {
        "ok": True, "version": VERSION, "profile": _profile_name(),
        "gates": {"memory": _truthy(_cfg_get(cfg, "memory", "write_approval", default=False)),
                  "skills": _truthy(_cfg_get(cfg, "skills", "write_approval", default=False))},
        "background_review": _truthy(_cfg_get(cfg, "auxiliary", "background_review", "enabled", default=True), default=True),
        "pending": {"memory": len(_queue_records("memory")), "skills": len(_queue_records("skills"))},
        "memory": {t: _memory_state(t) for t in ("memory", "user")},
        "skills": {"active": len(active),
                   "archived": len(skills) - len(active),
                   "agent_created": sum(1 for s in active if s.get("created_by") in ("agent", "learn"))},
    }


@router.get("/pending")
@_endpoint
def pending(subsystem: str = Query("all")):
    subs = ("memory", "skills") if subsystem == "all" else (subsystem,)
    records = []
    for s in subs:
        if s not in ("memory", "skills"):
            continue
        records.extend(_pending_record(r, s) for r in _queue_records(s))
    records.sort(key=lambda r: r.get("created_at", 0))
    return {"ok": True, "records": records}


@router.get("/memory")
@_endpoint
def memory():
    return {"ok": True, "targets": {t: _memory_state(t) for t in ("memory", "user")}}


@router.post("/memory/edit")
@_endpoint
def memory_edit(body: MemoryEdit):
    """Allowable edit through the published memory tool. The edit-base hash is
    frozen at review time; a changed file refuses the edit. With the gate on
    the tool stages the write for a Hermes-surface decision."""
    if body.target not in ("memory", "user"):
        return {"ok": False, "error": "invalid target"}
    if body.action not in ("add", "replace", "remove"):
        return {"ok": False, "error": "invalid action"}
    state = _memory_state(body.target)
    if state["sha"] != body.base_sha:
        return {"ok": False, "error": "changed_on_disk"}
    entries = state["entries"]
    if body.action == "add":
        args = {"action": "add", "target": body.target, "content": body.content or ""}
    else:
        idx = body.entry_index
        if idx is None or idx < 0 or idx >= len(entries):
            return {"ok": False, "error": "invalid entry index"}
        old = entries[idx]
        if body.action == "replace":
            args = {"action": "patch", "target": body.target, "old_text": old, "content": body.content or ""}
        else:
            args = {"action": "remove", "target": body.target, "old_text": old}
    before = entries
    result = _dispatch("memory", args, store=_store())
    if not result.get("success"):
        return {"ok": False, "error": result.get("error", "edit failed"), "result": result}
    staged = bool(result.get("staged"))
    after = _memory_entries(body.target)
    _journal_append({
        "actor": "user-gui", "subsystem": "memory",
        "action": "staged" if staged else body.action,
        "subject": body.target,
        "summary": (body.content or "")[:120],
        "pending_id": result.get("pending_id"),
        "before": before, "after": after,
    })
    return {"ok": True, "staged": staged, "pending_id": result.get("pending_id"),
            "target": _memory_state(body.target), "result": result}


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
        fm_err = _frontmatter_error(body.content)
        if fm_err:
            return {"ok": False, "error": fm_err}
        args = {"action": "edit", "name": body.name, "content": body.content}
    else:
        args = {"action": "write_file", "name": body.name,
                "file_path": body.file_path, "file_content": body.content}
    result = _dispatch("skill_manage", args)
    if not result.get("success"):
        return {"ok": False, "error": result.get("error", "edit failed"), "result": result}
    staged = bool(result.get("staged"))
    _journal_append({
        "actor": "user-gui", "subsystem": "skills",
        "action": "staged" if staged else "edit",
        "subject": body.name, "summary": body.file_path,
        "pending_id": result.get("pending_id"),
        "ops": [{"action": args["action"], "name": body.name, "file_path": body.file_path}],
    })
    return {"ok": True, "staged": staged, "pending_id": result.get("pending_id"),
            "sha": _sha(p), "result": result}


@router.post("/skills/create")
@_endpoint
def skill_create(body: SkillCreate):
    args = {"action": "create", "name": body.name, "content": body.content,
            "category": body.category or None}
    result = _dispatch("skill_manage", args)
    if not result.get("success"):
        return {"ok": False, "error": result.get("error", "create failed"), "result": result}
    staged = bool(result.get("staged"))
    _journal_append({"actor": "user-gui", "subsystem": "skills",
                     "action": "staged" if staged else "create",
                     "subject": body.name, "summary": body.category or "",
                     "pending_id": result.get("pending_id")})
    return {"ok": True, "staged": staged, "pending_id": result.get("pending_id"), "result": result}


@router.post("/skills/delete")
@_endpoint
def skill_delete(body: SkillName):
    result = _dispatch("skill_manage", {"action": "delete", "name": body.name})
    if not result.get("success"):
        return {"ok": False, "error": result.get("error", "delete failed"), "result": result}
    staged = bool(result.get("staged"))
    _journal_append({"actor": "user-gui", "subsystem": "skills",
                     "action": "staged" if staged else "delete",
                     "subject": body.name, "summary": "hard delete from board",
                     "pending_id": result.get("pending_id")})
    return {"ok": True, "staged": staged, "pending_id": result.get("pending_id"), "result": result}


# --------------------------------------------------------------------------- history

def _ledger_rows(limit: int = 400) -> list[dict[str, Any]]:
    p = _home() / "skills" / ".curator_ledger.jsonl"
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


def _read_blob(sha256: str) -> Optional[bytes]:
    """Snapshot bytes, or None when the blob is missing or its digest does not
    match its name (the core ledger's read_blob contract: a corrupt blob is no
    blob, so a tampered snapshot can never be restored or shown as a diff)."""
    if not sha256 or not re.fullmatch(r"[0-9a-f]{64}", sha256):
        return None
    p = _home() / ".curator_backups" / "blobs" / sha256
    try:
        data = p.read_bytes()
    except OSError:
        return None
    return data if _sha_bytes(data) == sha256 else None


def _text_write_bytes(content: str) -> bytes:
    """Bytes the core's text write produces for *content*. utils.files._atomic_write
    opens its temp file with os.fdopen(fd, "w", encoding="utf-8"), so the platform
    newline translation applies (LF becomes CRLF on Windows) and a snapshot is only
    byte-exactly restorable when that translation reproduces its bytes."""
    buf = io.BytesIO()
    wrapper = io.TextIOWrapper(buf, encoding="utf-8", newline=None)
    wrapper.write(content)
    wrapper.flush()
    data = buf.getvalue()
    wrapper.detach()
    return data


@router.get("/history")
@_endpoint
def history(subsystem: str = Query("all"), q: str = Query(""), limit: int = Query(150)):
    rows: list[dict[str, Any]] = []
    if subsystem in ("all", "skills"):
        dirs: dict[str, Optional[Path]] = {}
        for e in _ledger_rows():
            blockers = _ledger_restore_blockers(e, dirs)
            rows.append({
                "source": "ledger", "id": e.get("id"), "ts": e.get("ts"),
                "subsystem": "skills", "actor": e.get("actor", ""),
                "action": e.get("action", ""), "subject": e.get("skill", ""),
                "summary": f"{e.get('action', '')} {e.get('skill', '')}".strip(),
                "files_before": len(e.get("before") or []), "files_after": len(e.get("after") or []),
                "restorable": (bool(e.get("before")) and e.get("action") != "pre-rollback"
                               and not blockers),
                "restore_blockers": blockers,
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
                           and e.get("action") in ("edit", "add", "remove", "restore")),
        })
    if q:
        needle = q.lower()
        rows = [r for r in rows if needle in (r.get("subject", "") + " " + r.get("summary", "")).lower()]
    rows.sort(key=lambda r: r.get("ts") or "", reverse=True)
    return {"ok": True, "rows": rows[: max(1, min(limit, 500))]}


def _path_label(path: str) -> str:
    try:
        return Path(path).relative_to(_home()).as_posix()
    except ValueError:
        return Path(path).name


_ALLOWED_RESTORE_DIRS = ("assets/", "references/", "scripts/", "templates/")


def _ledger_restore_blockers(entry: dict[str, Any], dirs: dict[str, Optional[Path]]) -> list[str]:
    """Why a restore of this ledger row would be refused before dispatch, from the cheap
    checks only: the package must still exist and every snapshot member must sit inside the
    published skill_manage contract. Blob and byte-exactness checks stay in the restore,
    which still refuses the whole record when any of them fails."""
    skill = entry.get("skill", "")
    if skill not in dirs:
        dirs[skill] = _find_skill_dir(skill)
    d = dirs[skill]
    if d is None:
        return [f"skill '{skill}' no longer exists in this profile"]
    out: list[str] = []
    for key in ("before", "after"):
        for member in entry.get(key) or []:
            path = member.get("path") if isinstance(member, dict) else None
            if not path:
                continue
            try:
                rel = Path(path).resolve().relative_to(d.resolve()).as_posix()
            except ValueError:
                out.append(f"{_path_label(path)}: outside the skill package")
                continue
            if rel != "SKILL.md" and not rel.startswith(_ALLOWED_RESTORE_DIRS):
                out.append(f"{rel}: outside the published skill_manage contract")
    return out


@router.get("/history/diff")
@_endpoint
def history_diff(source: str = Query(...), id: str = Query(...)):
    if source == "ledger":
        entry = next((e for e in _ledger_rows(limit=100000) if e.get("id") == id), None)
        if entry is None:
            return {"ok": False, "error": "not_found"}
        before = {f["path"]: f.get("sha256") for f in entry.get("before") or []}
        after = {f["path"]: f.get("sha256") for f in entry.get("after") or []}
        files, diffs = [], []
        for path in sorted(set(before) | set(after)):
            b = _read_blob(before[path]) if path in before and before[path] else None
            a = _read_blob(after[path]) if path in after and after[path] else None
            bt = b.decode("utf-8", errors="replace") if b is not None else ""
            at = a.decode("utf-8", errors="replace") if a is not None else ""
            label = _path_label(path)
            files.append({"path": label, "before": bt, "after": at})
            diffs.append(_unified(bt, at, label))
        blockers = _ledger_restore_blockers(entry, {})
        return {"ok": True, "kind": "skill", "subject": entry.get("skill", ""),
                "files": files, "diff": "\n".join(d for d in diffs if d) or "(no textual change)",
                "restorable": (bool(before) and entry.get("action") != "pre-rollback"
                               and not blockers),
                "restore_blockers": blockers}
    entry = next((e for e in _journal_read() if e.get("id") == id), None)
    if entry is None:
        return {"ok": False, "error": "not_found"}
    if entry.get("subsystem") == "memory" and entry.get("before") is not None:
        target = entry.get("subject") or "memory"
        label = "USER.md" if target == "user" else "MEMORY.md"
        bt = _ENTRY_DELIMITER.join(entry.get("before") or [])
        at = _ENTRY_DELIMITER.join(entry.get("after") or [])
        return {"ok": True, "kind": "memory", "subject": target,
                "files": [{"path": label, "before": bt, "after": at}],
                "diff": _unified(bt, at, label) or "(no textual change)",
                "restorable": entry.get("action") in ("edit", "add", "remove", "restore")}
    ops = entry.get("ops") or []
    text = "\n".join(f"{o.get('action', '')} {o.get('name', '')} {o.get('file_path') or ''}".strip() for o in ops)
    return {"ok": True, "kind": "decision", "subject": entry.get("subject", ""),
            "files": [], "diff": text or entry.get("summary", ""),
            "restorable": False}


@router.post("/history/restore")
@_endpoint
def history_restore(body: RestoreBody):
    """Restore typed per-target snapshots with conflict checks. Incompatible
    records (live state drifted from the recorded after-state, including later
    deletions) are refused. Every target and snapshot blob is pre-validated
    before any dispatch: a missing or corrupt blob, an out-of-contract path, or
    bytes the published text write cannot reproduce exactly refuse the whole
    record — never a partial restore. There is no force path. The rebuild goes
    through the published tool registry, so with a gate on it stages for a
    Hermes-surface decision."""
    if body.source == "journal":
        entry = next((e for e in _journal_read() if e.get("id") == body.id), None)
        if entry is None:
            return {"ok": False, "error": "not_found"}
        if entry.get("subsystem") != "memory" or entry.get("before") is None:
            return {"ok": False, "error": "not_restorable"}
        target = entry.get("subject") or "memory"
        current = _memory_entries(target)
        after = entry.get("after")
        if after is not None and current != after:
            return {"ok": False, "error": "changed_since",
                    "message": "memory changed after this record; restore refused to protect newer content"}
        before = entry.get("before") or []
        ops = ([{"action": "remove", "old_text": e} for e in current if e not in before]
               + [{"action": "add", "content": e} for e in before if e not in current])
        if not ops:
            return {"ok": True, "message": "already at this state"}
        result = _dispatch("memory", {"action": "batch", "target": target, "operations": ops}, store=_store())
        if not result.get("success"):
            return {"ok": False, "error": result.get("error", "restore failed")}
        staged = bool(result.get("staged"))
        restored = _memory_entries(target)
        _journal_append({"actor": "user-gui", "subsystem": "memory",
                         "action": "staged" if staged else "restore",
                         "subject": target, "summary": f"restore to {body.id}",
                         "pending_id": result.get("pending_id"),
                         "before": current, "after": restored, "restored_from": body.id})
        return {"ok": True, "staged": staged, "pending_id": result.get("pending_id"),
                "target": _memory_state(target)}
    # ledger: rebuild the skill package file-by-file from the before snapshot
    entry = next((e for e in _ledger_rows(limit=100000) if e.get("id") == body.id), None)
    if entry is None:
        return {"ok": False, "error": "not_found"}
    skill = entry.get("skill", "")
    d = _find_skill_dir(skill)
    if d is None:
        return {"ok": False, "error": "skill_not_found",
                "message": f"skill '{skill}' no longer exists in this profile"}
    before = {f["path"]: f.get("sha256") for f in entry.get("before") or []}
    after = {f["path"]: f.get("sha256") for f in entry.get("after") or []}
    if not before:
        return {"ok": False, "error": "not_restorable"}
    for path, sha in after.items():
        p = Path(path)
        if not p.exists():
            return {"ok": False, "error": "missing_after_state",
                    "message": f"{_path_label(path)} was deleted after this record; restore refused"}
        if _sha(p) != sha:
            return {"ok": False, "error": "changed_since",
                    "message": f"{_path_label(path)} changed after this record; restore refused"}
    for path in before:
        if path not in after and Path(path).exists():
            return {"ok": False, "error": "changed_since",
                    "message": f"{_path_label(path)} was recreated after this record; restore refused"}
    # Pre-validate every member before any dispatch: all-or-nothing. A member
    # outside the published contract, missing its blob, or not byte-exactly
    # restorable refuses the whole record instead of being skipped.
    allowed_dirs = ("assets/", "references/", "scripts/", "templates/")
    problems, planned = [], []
    for path, sha in before.items():
        p = Path(path)
        try:
            rel = p.resolve().relative_to(d.resolve()).as_posix()
        except ValueError:
            problems.append(f"{_path_label(path)}: outside the skill package")
            continue
        if rel != "SKILL.md" and not rel.startswith(allowed_dirs):
            problems.append(f"{rel}: outside the published skill_manage contract")
            continue
        data = _read_blob(sha) if sha else None
        if data is None:
            problems.append(f"{rel}: snapshot blob missing or corrupt")
            continue
        try:
            content = data.decode("utf-8")
        except UnicodeDecodeError:
            problems.append(f"{rel}: non-UTF-8 bytes cannot be restored exactly")
            continue
        # The core writes text through a platform newline translation, so undo that
        # here and keep only the content the write reproduces byte for byte.
        content = content.replace("\r\n", "\n")
        if _text_write_bytes(content) != data:
            problems.append(f"{rel}: snapshot bytes cannot be reproduced by the published text write")
            continue
        planned.append(("patch" if rel == "SKILL.md" else "write_file", rel, content))
    for path in after:
        if path in before:
            continue
        p = Path(path)
        try:
            rel = p.resolve().relative_to(d.resolve()).as_posix()
        except ValueError:
            problems.append(f"{_path_label(path)}: outside the skill package")
            continue
        if not rel.startswith(allowed_dirs):
            problems.append(f"{rel}: outside the published skill_manage contract")
            continue
        planned.append(("remove_file", rel, None))
    if problems:
        return {"ok": False, "error": "incompatible_restore",
                "message": "restore refused before dispatch: " + "; ".join(problems),
                "members": problems}
    ops = []
    for kind, rel, content in planned:
        if kind == "patch":
            ops.append({"action": "patch", "name": skill, "content": content})
        elif kind == "write_file":
            ops.append({"action": "write_file", "name": skill, "file_path": rel, "file_content": content})
        else:
            ops.append({"action": "remove_file", "name": skill, "file_path": rel})
    if not ops:
        return {"ok": False, "error": "nothing_to_restore"}
    result = _dispatch("skill_manage", {"action": "batch", "operations": ops})
    if not result.get("success"):
        return {"ok": False, "error": result.get("error", "restore failed")}
    staged = bool(result.get("staged"))
    _journal_append({"actor": "user-gui", "subsystem": "skills",
                     "action": "staged" if staged else "restore",
                     "subject": skill, "summary": f"restore to ledger {body.id}",
                     "pending_id": result.get("pending_id"),
                     "restored_from": body.id})
    return {"ok": True, "staged": staged, "pending_id": result.get("pending_id"),
            "result": result}