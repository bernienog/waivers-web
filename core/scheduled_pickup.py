"""Ejecutor de Free Agent Add programado (default: domingo 00:00:01 Pacific)."""

from __future__ import annotations

import base64
import datetime as _dt
import json
import os
import random
import time
from zoneinfo import ZoneInfo

from core import sleeper_private as priv
from core import sleeper_public as pub
from core.db import connect
from core.week import current_week_default

PACIFIC_TZ = ZoneInfo("America/Los_Angeles")

# Backoff (s) cuando la ventana de FA aún no abre al primer intento.
WAIVER_WINDOW_RETRIES = (2.0, 3.0, 4.0, 5.0, 6.0)
TRANSIENT_RETRIES = (3.0, 5.0)
PREFLIGHT_LEAD_S = 90.0


def next_sunday_pacific(now: _dt.datetime | None = None,
                        second: int = 1) -> _dt.datetime:
    """Próximo domingo a las 00:00:{second} hora de pared del Pacífico
    (`America/Los_Angeles`, respetando DST automáticamente).

    Si ya es domingo después de las 00:00:{second} Pacific, devuelve el
    domingo de la siguiente semana.
    """
    ref = (now or _dt.datetime.now(_dt.timezone.utc)).astimezone(PACIFIC_TZ)
    # weekday(): lun=0 .. sáb=5, dom=6
    days_ahead = (6 - ref.weekday()) % 7
    cand_date = ref.date() + _dt.timedelta(days=days_ahead)
    cand = _dt.datetime(cand_date.year, cand_date.month, cand_date.day,
                        0, 0, int(second), tzinfo=PACIFIC_TZ)
    if cand <= ref:
        cand_date = cand_date + _dt.timedelta(days=7)
        cand = _dt.datetime(cand_date.year, cand_date.month, cand_date.day,
                            0, 0, int(second), tzinfo=PACIFIC_TZ)
    return cand


def parse_target_time(at_str: str, tz_mode: str = "local",
                      now: _dt.datetime | None = None) -> _dt.datetime:
    """Parsea `--at` como 'YYYY-MM-DD HH:MM:SS' (o 'YYYY-MM-DD HH:MM' o
    'HH:MM:SS' / 'HH:MM') en zona `local` o `pacific`."""
    raw = (at_str or "").strip()
    if not raw:
        return next_sunday_pacific(now=now)
    local_tz = _dt.datetime.now().astimezone().tzinfo or _dt.timezone.utc
    tz = PACIFIC_TZ if tz_mode.lower() in ("pacific", "pst", "pdt", "la") else local_tz
    ref = (now or _dt.datetime.now(_dt.timezone.utc)).astimezone(tz)

    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S",
                "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M"):
        try:
            naive = _dt.datetime.strptime(raw, fmt)
            return naive.replace(tzinfo=tz)
        except ValueError:
            continue

    for fmt in ("%H:%M:%S", "%H:%M"):
        try:
            t = _dt.datetime.strptime(raw, fmt).time()
            cand = _dt.datetime(ref.year, ref.month, ref.day,
                                t.hour, t.minute, t.second, tzinfo=tz)
            if cand <= ref:
                cand = cand + _dt.timedelta(days=1)
            return cand
        except ValueError:
            continue

    raise ValueError(
        f"Formato de --at no reconocido: {at_str!r}. "
        "Usa 'YYYY-MM-DD HH:MM:SS' o 'HH:MM:SS'."
    )


def jwt_expired_or_missing(tok: str | None = None,
                           now_ms: int | None = None) -> tuple[bool, str]:
    """Chequeo local de JWT sin tocar red."""
    tok = (tok if tok is not None else os.environ.get("SLEEPER_JWT", "")).strip()
    if not tok:
        return True, "Falta SLEEPER_JWT en .env"
    try:
        seg = tok.split(".")[1]
        seg += "=" * (-len(seg) % 4)
        exp = json.loads(base64.urlsafe_b64decode(seg)).get("exp")
        if not exp:
            return False, ""
        ms = int(exp) * (1000 if int(exp) < 1_000_000_000_000 else 1)
        ahora = now_ms if now_ms is not None else int(time.time() * 1000)
        if ms <= ahora:
            return True, "SLEEPER_JWT expirado: re-conecta sesión antes de ejecutar"
        return False, ""
    except Exception:
        return True, "SLEEPER_JWT ilegible"


def classify_pickup_error(raw: str = "", exc: Exception | None = None,
                          window_opened: bool = False) -> str:
    """Clasifica fallo de pickup: auth, taken, roster_invalid, waiver_closed,
    player_locked, transient o unknown."""
    if exc is not None:
        name = type(exc).__name__.lower()
        msg = str(exc).lower()
        if any(k in name or k in msg for k in (
            "timeout", "connection", "temporar", "reset by peer", "remotedisconnected"
        )):
            return "transient"
        if "401" in msg or "403" in msg or "jwt" in msg or "unauth" in msg:
            return "auth"
        return "unknown"

    low = (raw or "").lower()
    if any(k in low for k in (
        "unauthorized", "unauthenticated", "invalid token", "jwt", "forbidden",
        "not logged in", "authentication"
    )):
        return "auth"
    if any(k in low for k in (
        "already owned", "already on a roster", "claimed by another",
        "not available", "is rostered", "player is owned", "taken"
    )):
        return "taken"
    if any(k in low for k in (
        "too many players", "roster is full", "not on your roster",
        "drop player", "taxi", "reserve", "ir slot", "invalid drop",
        "cannot drop", "already started"
    )):
        return "roster_invalid"
    if any(k in low for k in (
        "on waivers", "waiver", "not a free agent", "locked",
        "cannot add", "free agency"
    )):
        return "player_locked" if window_opened else "waiver_closed"
    if any(k in low for k in (
        "502", "503", "504", "500", "bad gateway", "service unavailable",
        "rate limit", "429", "timeout"
    )):
        return "transient"
    return "unknown"


def load_queue(path: str) -> dict:
    """Lee y valida el archivo JSON de cola."""
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError("La cola debe ser un objeto JSON con league_id e items")
    league_id = str(data.get("league_id") or "").strip()
    if not league_id:
        raise ValueError("Falta 'league_id' en la cola")
    raw_items = data.get("items")
    if not isinstance(raw_items, list) or not raw_items:
        raise ValueError("Falta lista no vacía 'items' en la cola")

    items = []
    for idx, it in enumerate(raw_items, 1):
        if not isinstance(it, dict):
            raise ValueError(f"Item #{idx} debe ser un objeto JSON")
        add_id = str(it.get("add") or "").strip()
        if not add_id:
            raise ValueError(f"Item #{idx} no tiene 'add' (player_id)")
        drop_id = str(it.get("drop") or "").strip()
        slot = str(it.get("slot") or "").strip()
        items.append({
            "index": idx,
            "add": add_id,
            "drop": drop_id,
            "slot": slot,
            "note": str(it.get("note") or "").strip(),
            "add_name": str(it.get("add_name") or "").strip(),
            "drop_name": str(it.get("drop_name") or "").strip(),
        })
    return {"league_id": league_id, "items": items}


def _player_label(pid: str, fallback: str, pmap: dict) -> str:
    if fallback:
        return f"{fallback} ({pid})"
    info = pmap.get(str(pid)) if pmap else None
    if info and info.get("name"):
        pos = info.get("pos") or ""
        team = info.get("team") or ""
        extra = " ".join(x for x in (pos, team) if x)
        return f"{info['name']} [{extra}] ({pid})" if extra else f"{info['name']} ({pid})"
    return str(pid)


def _default_kicked_teams(leg: int, check_ms: int) -> set[str]:
    from core import nfl_schedule as sched
    cx = connect()
    try:
        rows = sched.ensure_week(cx, leg, now_ms=check_ms)
        return sched.kicked_teams(rows, check_ms)
    finally:
        cx.close()


def preflight(league_id: str, items: list[dict], user_id: str, *,
              target_ms: int | None = None,
              _get_bundle=pub.get_league_bundle,
              _get_players_map=None,
              _get_kicked_teams=None) -> dict:
    """Lectura única pre-vuelo (T-90s): valida roster, slots, Taxi/IR,
    kickoffs de drops y poda jugadores ya tomados o propios antes de disparar."""
    b = _get_bundle(league_id, user_id)
    lg = b.get("league") or {}
    roster = b.get("roster")
    rosters = b.get("rosters") or []
    if not roster:
        raise RuntimeError("No encontré tu roster en esa liga")

    rid = int(roster["roster_id"])
    my_players = {str(p) for p in (roster.get("players") or [])}
    starters = {str(p) for p in (roster.get("starters") or [])
                if str(p) and str(p) != "0"}
    locked_drops = (
        {str(p) for p in (roster.get("taxi") or [])}
        | {str(p) for p in (roster.get("reserve") or [])}
    )
    rostered_all = pub.get_rostered_ids(league_id, _rosters=rosters)
    space = pub.roster_space(lg, roster)
    free_slots = int(space.get("free", 0))
    settings = lg.get("settings") or {}
    bench_lock = int(settings.get("bench_lock") or 0) == 1
    try:
        leg = int(settings.get("leg") or 0)
    except (TypeError, ValueError):
        leg = 0
    week = leg or current_week_default()

    pmap = {}
    if _get_players_map is not None:
        try:
            pmap = _get_players_map() or {}
        except Exception:
            pmap = {}

    kicked: set[str] = set()
    if leg > 0 and (lg.get("status") or "") == "in_season":
        check_ms = int(target_ms) if target_ms else int(time.time() * 1000)
        try:
            fn = _get_kicked_teams or _default_kicked_teams
            kicked = {str(t).upper() for t in (fn(leg, check_ms) or ())}
        except Exception:
            kicked = set()

    active = []
    pruned = []
    for it in items:
        add_id = str(it["add"])
        drop_id = str(it["drop"] or "")
        enriched = dict(it)
        enriched["add_label"] = _player_label(add_id, it.get("add_name", ""), pmap)
        enriched["drop_label"] = (_player_label(drop_id, it.get("drop_name", ""), pmap)
                                  if drop_id else "sin drop (slot libre)")
        drop_team = str((pmap.get(drop_id) or {}).get("team") or "").upper() if drop_id else ""
        drop_played_locked = bool(
            drop_id and drop_team and drop_team in kicked
            and (drop_id in starters or bench_lock)
        )

        reason = ""
        if add_id in my_players:
            reason = "ya está en tu roster"
        elif add_id in rostered_all:
            reason = "ya tiene dueño en la liga"
        elif drop_id and drop_id == add_id:
            reason = "no puedes dropear al mismo jugador"
        elif drop_id and drop_id not in my_players:
            reason = "el drop no está en tu roster"
        elif drop_id and drop_id in locked_drops:
            reason = "el drop está en taxi/IR"
        elif drop_played_locked:
            reason = "el drop ya jugó esta semana"
        elif not drop_id and free_slots <= 0:
            reason = "sin drop y sin espacios libres"

        if reason:
            enriched["skip_reason"] = reason
            pruned.append(enriched)
        else:
            active.append(enriched)

    return {
        "league_id": str(league_id),
        "league_name": lg.get("name") or str(league_id),
        "roster_id": rid,
        "week": week,
        "free_slots": free_slots,
        "my_players": my_players,
        "locked_drops": locked_drops,
        "rostered_all": rostered_all,
        "active": active,
        "pruned": pruned,
    }


def _record_claim(cx, league_id: str, week: int, add_id: str, drop_id: str,
                  ok: bool, data: dict | None, raw: str):
    if cx is None:
        return
    now = int(time.time() * 1000)
    cx.execute(
        "INSERT INTO claims (player_id, league_id, week, league_bid,"
        " drop_player_id, status, user_status, payload_json, http_status,"
        " sent_at, transaction_id, error_text, resolved_at, resolution)"
        " VALUES (?,?,?,?,?,?,?, ?,?,?,?, ?,?,?)",
        (str(add_id), str(league_id), int(week), 0, str(drop_id or ""),
         "resolved" if ok else "failed", "ready",
         json.dumps({"source": "scheduled_pickup", "add": str(add_id),
                     "drop": str(drop_id or "")}),
         200 if ok else None, now,
         (data or {}).get("transaction_id") if data else None,
         None if ok else (raw or "")[:500], now if ok else None,
         "won" if ok else None),
    )
    cx.commit()


def execute_queue(pf: dict, *, dry_run: bool = True, log=print,
                  _add_fa=priv.add_free_agent,
                  _sleep=time.sleep,
                  _db_connect=connect,
                  _jitter=None) -> list[dict]:
    """Ejecuta la cola activa secuencialmente con fallbacks, clasificación
    de errores y cadencia educada."""
    league_id = pf["league_id"]
    rid = pf["roster_id"]
    week = pf["week"]
    free_slots = int(pf["free_slots"])
    owned = set(pf["my_players"])
    used_drops: set[str] = set()
    filled_slots: set[str] = set()
    window_opened = False
    results: list[dict] = []
    aborted_auth = False

    cx = None if dry_run else _db_connect()
    try:
        fired_any = False
        for it in pf["active"]:
            add_id = str(it["add"])
            drop_id = str(it["drop"] or "")
            slot = str(it["slot"] or "")
            add_lbl = it.get("add_label") or add_id
            drop_lbl = it.get("drop_label") or (drop_id or "slot libre")

            if aborted_auth:
                results.append({"item": it, "status": "skipped",
                                "reason": "abortado por error de sesión/JWT"})
                continue
            if slot and slot in filled_slots:
                reason = f"slot '{slot}' cubierto"
                log(f"  skip #{it['index']} +{add_lbl} ({reason})")
                results.append({"item": it, "status": "skipped", "reason": reason})
                continue
            if drop_id and drop_id in used_drops:
                reason = f"drop {drop_lbl} usado"
                log(f"  skip #{it['index']} +{add_lbl} ({reason})")
                results.append({"item": it, "status": "skipped", "reason": reason})
                continue
            if add_id in owned:
                reason = "ya agregado"
                log(f"  skip #{it['index']} +{add_lbl} ({reason})")
                results.append({"item": it, "status": "skipped", "reason": reason})
                continue
            if not drop_id and free_slots <= 0:
                reason = "sin espacios libres"
                log(f"  skip #{it['index']} +{add_lbl} ({reason})")
                results.append({"item": it, "status": "skipped", "reason": reason})
                continue

            if dry_run:
                log(f"  dry #{it['index']} +{add_lbl} -{drop_lbl}"
                    + (f" [{slot}]" if slot else ""))
                results.append({"item": it, "status": "dry_run",
                                "transaction_id": None, "reason": ""})
                owned.add(add_id)
                if drop_id:
                    used_drops.add(drop_id)
                else:
                    free_slots -= 1
                if slot:
                    filled_slots.add(slot)
                continue

            if fired_any:
                pause = 1.5 + (_jitter() if _jitter is not None else random.random() * 0.8)
                _sleep(pause)
            fired_any = True

            ok = False
            data = None
            raw = ""
            category = ""
            attempts = 0
            w_idx = 0
            t_idx = 0

            while True:
                attempts += 1
                try:
                    ok, data, raw = _add_fa(league_id, add_id, drop_id, rid)
                    exc = None
                except Exception as e:
                    ok, data, raw, exc = False, None, str(e), e

                if ok:
                    window_opened = True
                    break

                category = classify_pickup_error(raw=raw, exc=exc,
                                                 window_opened=window_opened)
                if category == "auth":
                    log(f"  AUTH #{it['index']} +{add_lbl}: sesión rechazada, abortando")
                    aborted_auth = True
                    break
                if category == "waiver_closed" and w_idx < len(WAIVER_WINDOW_RETRIES):
                    wait_s = WAIVER_WINDOW_RETRIES[w_idx]
                    w_idx += 1
                    log(f"  retry #{it['index']} +{add_lbl}: waivers ({attempts}), +{wait_s:.0f}s")
                    _sleep(wait_s)
                    continue
                if category == "transient" and t_idx < len(TRANSIENT_RETRIES):
                    wait_s = TRANSIENT_RETRIES[t_idx]
                    t_idx += 1
                    log(f"  retry #{it['index']} +{add_lbl}: red ({attempts}), +{wait_s:.0f}s")
                    _sleep(wait_s)
                    continue
                break

            _record_claim(cx, league_id, week, add_id, drop_id, ok, data, raw)
            if ok:
                tid = (data or {}).get("transaction_id")
                log(f"  OK #{it['index']} +{add_lbl} -{drop_lbl} tid={tid}")
                owned.add(add_id)
                if drop_id:
                    used_drops.add(drop_id)
                else:
                    free_slots -= 1
                if slot:
                    filled_slots.add(slot)
                results.append({"item": it, "status": "ok",
                                "transaction_id": tid, "attempts": attempts,
                                "reason": ""})
            else:
                log(f"  FAIL:{category} #{it['index']} +{add_lbl} -{drop_lbl} "
                    f"({attempts}) {raw[:120]}")
                results.append({"item": it, "status": "failed",
                                "category": category, "attempts": attempts,
                                "reason": raw[:200]})
    finally:
        if cx is not None:
            cx.close()
    return results


def sleep_until(target: _dt.datetime, *, label: str = "", log=print,
                _now=None, _sleep=time.sleep):
    """Duerme hasta `target` con ajuste final corto."""
    now_fn = _now or (lambda: _dt.datetime.now(_dt.timezone.utc))
    target_utc = target.astimezone(_dt.timezone.utc)
    rem = (target_utc - now_fn()).total_seconds()
    if rem <= 0:
        return
    if label:
        local_tz = _dt.datetime.now().astimezone().tzinfo
        log(f"esperando {int(rem)}s hasta {label} ({target.astimezone(local_tz).strftime('%H:%M:%S')})")
    while True:
        rem = (target_utc - now_fn()).total_seconds()
        if rem <= 0:
            return
        if rem > 30:
            _sleep(min(rem - 15, 60.0))
        elif rem > 1.0:
            _sleep(rem - 0.5)
        else:
            _sleep(rem)
            return
