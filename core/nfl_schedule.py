"""Calendario NFL semanal (kickoffs) desde el scoreboard público de Sleeper.

Un GET por fecha a `/scores/nfl/date/{YYYY-MM-DD}`: equipos, `start_time`
(ms), `status` y `week`. Verificado contra el HAR `sleeper6.com.har` (visto
con mlb/nba/nhl) más GETs propios: nfl sigue la misma plantilla, público y
sin auth.

Se GUARDA por `game_id` en la DB local; solo se refresca en lunes del
Pacífico (fechas jue–mar, una vez por semana como máximo, y se salta si la
semana guardada ya está toda en `complete`). El resto de la semana: cero
llamadas. Semana vacía (offseason o sin filas): sin datos, sin exención —
todo sigue en W, que es la dirección segura.
"""

import datetime as _dt

from .fetch import sleeper_get

SCORES_URL = "https://api.sleeper.app/scores/nfl/date/{}"

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS nfl_games (
  game_id TEXT PRIMARY KEY,
  season TEXT NOT NULL DEFAULT '',
  week INTEGER NOT NULL DEFAULT 0,
  away TEXT NOT NULL DEFAULT '',
  home TEXT NOT NULL DEFAULT '',
  start_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT '',
  fetched_at INTEGER NOT NULL DEFAULT 0
);
"""


def ensure_schema(cx):
    """Crea la tabla si no existe (DBs viejas: sin migrar nada más)."""
    cx.execute(SCHEMA_SQL)
    cx.commit()


def _to_ms(value):
    try:
        numero = int(value)
    except (TypeError, ValueError):
        return 0
    return numero if numero > 0 else 0


def parse_games(payload):
    """Normaliza la respuesta del scoreboard a filas guardables.

    Salta filas sin `game_id` o sin los dos equipos: un hueco nunca puede
    fabricar un bye (un equipo ausente por parse malo saldría como "en
    descanso" y regalaría un `+`).
    """
    out = []
    for row in payload or []:
        if not isinstance(row, dict):
            continue
        gid = str(row.get("game_id") or "")
        md = row.get("metadata") or {}
        if not isinstance(md, dict):
            continue
        away = str(md.get("away_team") or "").upper()
        home = str(md.get("home_team") or "").upper()
        if not gid or not away or not home:
            continue
        try:
            week = int(row.get("week") or 0)
        except (TypeError, ValueError):
            week = 0
        out.append({
            "game_id": gid,
            "season": str(row.get("season") or ""),
            "week": week,
            "away": away,
            "home": home,
            "start_ms": _to_ms(row.get("start_time")),
            "status": str(row.get("status") or ""),
        })
    return out


def fetch_day(date_str):
    """Una fecha del scoreboard (1 GET). Lanza si Sleeper falla: el caller
    decide (sin datos no hay exención, nunca un `+` inventado)."""
    r = sleeper_get(SCORES_URL.format(date_str), timeout=20)
    r.raise_for_status()
    data = r.json()
    return parse_games(data if isinstance(data, list) else [])


def pacific_today(now_ms=None):
    """Fecha actual en el Pacífico (el día que manda para el lunes)."""
    import time as _t

    ahora = _dt.datetime.fromtimestamp(
        (now_ms if now_ms is not None else int(_t.time() * 1000)) / 1000,
        _dt.timezone.utc)
    try:
        from zoneinfo import ZoneInfo
        return ahora.astimezone(ZoneInfo("America/Los_Angeles")).date()
    except Exception:
        return ahora.date()


def _window_dates(monday):
    """Jue–mar alrededor de ese lunes (6 fechas): cubre la semana NFL."""
    return [(monday + _dt.timedelta(days=d)).isoformat()
            for d in (-4, -3, -2, -1, 0, 1)]


def _stored_week(cx, week):
    try:
        return cx.execute(
            "SELECT game_id, away, home, start_ms, status, fetched_at"
            " FROM nfl_games WHERE week = ?", (int(week),)).fetchall()
    except Exception:
        return []


# Tope de intentos en memoria (por semana): si la semana viene vacía
# (offseason) no se repiten los 6 GETs en cada carga, solo una vez por
# proceso cada 24 h. La DB guarda los juegos; esto solo guarda intentos.
_LAST_TRY: dict = {}

# Una semana NFL real nunca tiene menos de 13 juegos (6 byes como máximo).
# Con menos filas, el slate está incompleto: sirve para locks (un kickoff
# guardado es un hecho) pero NO para byes (un ausente puede ser hueco).
MIN_SLATE = 13

REFRESH_GUARD_MS = 24 * 3600_000


def _upsert(cx, games, ahora):
    n = 0
    for g in games:
        cx.execute(
            "INSERT OR REPLACE INTO nfl_games (game_id, season, week,"
            " away, home, start_ms, status, fetched_at)"
            " VALUES (?,?,?,?,?,?,?,?)",
            (g["game_id"], g["season"], g["week"], g["away"],
             g["home"], g["start_ms"], g["status"], ahora))
        n += 1
    if n:
        cx.commit()
    return n


def _should_fetch(filas, ahora):
    if not filas:
        return True
    completa = all(str(r["status"] or "") == "complete" for r in filas)
    if completa:
        return False
    return max(int(r["fetched_at"] or 0) for r in filas) <= ahora - 12 * 3600_000


def refresh_monday(cx, week, now_ms=None, _fetch=fetch_day):
    """Guarda la semana si hace falta y devuelve sus filas.

    Salta el fetch cuando la semana guardada ya está toda en `complete`
    (un resultado no se des-completa) o cuando se refrescó hace menos de
    12 h. Fuera de eso, trae las 6 fechas jue–mar. `_fetch` es separable
    para probar sin red.
    """
    import time as _t

    ahora = now_ms if now_ms is not None else int(_t.time() * 1000)
    try:
        wk = int(week or 0)
    except (TypeError, ValueError):
        return []
    if wk <= 0:
        return []
    ensure_schema(cx)
    filas = _stored_week(cx, wk)
    if not _should_fetch(filas, ahora):
        return list(filas)
    try:
        monday = pacific_today(ahora)
        # Solo tiene sentido alrededor del lunes; fuera de ahí no se toca
        # la red por esta vía (el caller ya gatea, esto es el seguro).
        if monday.weekday() != 0:
            return list(filas)
        for fecha in _window_dates(monday):
            _upsert(cx, _fetch(fecha), ahora)
    except Exception:
        # Sin red no hay exención: se devuelve lo guardado (puede ser
        # vacío) y la fila queda en W.
        pass
    return _stored_week(cx, wk)


def ensure_week(cx, week, now_ms=None, _fetch=fetch_day):
    """Cobertura perezosa para filas con pool libre (jue–dom y libres
    diarias): si la semana no tiene filas guardadas, trae una ventana
    rodante de 6 fechas alrededor de hoy, una sola vez cada 24 h por
    proceso. Nunca lanza: sin datos devuelve lo que haya (quizá vacío).
    """
    import time as _t

    ahora = now_ms if now_ms is not None else int(_t.time() * 1000)
    try:
        wk = int(week or 0)
    except (TypeError, ValueError):
        return []
    if wk <= 0:
        return []
    ensure_schema(cx)
    filas = _stored_week(cx, wk)
    if filas and not _should_fetch(filas, ahora):
        return list(filas)
    if _LAST_TRY.get(wk, 0) > ahora - REFRESH_GUARD_MS:
        return list(filas)
    _LAST_TRY[wk] = ahora
    try:
        hoy = pacific_today(ahora)
        for adelanto in range(-4, 2):
            _upsert(cx, _fetch((hoy + _dt.timedelta(days=adelanto)).isoformat()),
                    ahora)
    except Exception:
        pass
    return _stored_week(cx, wk)


def kicked_teams(rows, now_ms):
    """Equipos cuyo kickoff ya pasó (juegan o jugaron). Un kickoff guardado
    es un hecho aunque el slate esté incompleto: lo ausente simplemente no
    bloquea (misma conducta que hoy)."""
    out = set()
    for r in rows or []:
        try:
            empezo = int(r["start_ms"] or 0) <= now_ms
        except (TypeError, ValueError):
            continue
        if empezo:
            for t in (str(r["away"] or "").upper(),
                      str(r["home"] or "").upper()):
                if t:
                    out.add(t)
    return out


def monday_free_teams(cx, week, all_teams, now_ms=None, _fetch=fetch_day):
    """`(bye, pre_kickoff)`: equipos agregables el lunes en semanal.

    - `bye`: de los 32, los que no juegan esta semana.
    - `pre_kickoff`: juegan hoy pero el kickoff todavía no llega
      (`start_ms` futuro y sin completar). No se confía en el vocabulario
      de `status`: lo que ya empezó o terminó nunca sale aquí.
    Sin filas para la semana: `(set(), set())`.
    """
    import time as _t

    ahora = now_ms if now_ms is not None else int(_t.time() * 1000)
    filas = refresh_monday(cx, week, now_ms=ahora, _fetch=_fetch)
    if not filas:
        return set(), set()
    jugando = set()
    previo = set()
    for r in filas:
        jugando.add(str(r["away"] or "").upper())
        jugando.add(str(r["home"] or "").upper())
        try:
            inicio = int(r["start_ms"] or 0)
        except (TypeError, ValueError):
            continue
        if inicio > ahora and str(r["status"] or "") != "complete":
            previo.add(str(r["away"] or "").upper())
            previo.add(str(r["home"] or "").upper())
    todos = {str(t or "").upper() for t in (all_teams or ())} - {""}
    jugando.discard("")
    previo.discard("")
    # Bye solo con slate completo: un ausente en un slate a medias puede
    # ser hueco de fetch, y eso regalaría un `+`.
    bye = todos - jugando if len(filas) >= MIN_SLATE else set()
    return bye, previo
