import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  codigoDe,
  textoDeError,
  type ScheduledQueue,
  type ScheduledQueueItem,
} from '../api';
import type { League } from '../types';
import { Avatar, PosChip } from './PlayerBits';

interface SearchHit {
  player_id: string;
  name: string;
  pos?: string;
  team?: string;
  rank?: number | null;
  inj?: string | null;
}

interface RosterPlayer {
  player_id: string;
  name: string;
  pos?: string;
  team?: string;
}

type ScheduleMode = 'sunday' | 'custom';

function toDatetimeLocalValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/** Convierte valor de <input type="datetime-local"> a "YYYY-MM-DD HH:MM:SS". */
function toCliAt(val: string): string {
  const clean = (val || '').trim().replace('T', ' ');
  if (!clean) return '';
  return clean.length === 16 ? `${clean}:01` : clean;
}

/** Calcula el próximo domingo 00:00:01 en America/Los_Angeles para mostrarlo en
 *  hora del Pacífico y en la hora local del usuario. */
function nextSundayPreview(): { pacific: string; local: string } {
  const now = new Date();
  const fmtParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmtParts.formatToParts(now).map((p) => [p.type, p.value]));
  const wdMap: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  const wd = wdMap[parts.weekday] ?? 0;
  let addDays = (6 - wd + 7) % 7;
  const h = Number(parts.hour);
  const m = Number(parts.minute);
  const s = Number(parts.second);
  if (addDays === 0 && (h > 0 || m > 0 || s >= 1)) addDays = 7;

  // Buscar el instante UTC exacto que corresponde a YYYY-MM-DD 00:00:01 en LA
  const baseUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + addDays, 8, 0, 1);
  // Ajustar si está en PDT (-7) o PST (-8)
  const cand = new Date(baseUtc);
  const checkH = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      hour12: false,
    }).format(cand),
  );
  const exact = checkH === 1 ? new Date(baseUtc - 3600_000) : cand;

  const pacific = new Intl.DateTimeFormat('es-MX', {
    timeZone: 'America/Los_Angeles',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(exact);
  const local = exact.toLocaleString('es-MX', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return { pacific, local };
}

export default function ScheduledFaPanel({ leagues, defaultLeagueId, active }: {
  leagues: League[];
  defaultLeagueId: string;
  active: boolean;
}) {
  const [leagueId, setLeagueId] = useState(defaultLeagueId);
  const [items, setItems] = useState<ScheduledQueueItem[]>([]);
  const [savedPath, setSavedPath] = useState('');
  const [hasDiskFile, setHasDiskFile] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState('');

  // Horario elegido
  const [mode, setMode] = useState<ScheduleMode>('sunday');
  const [customAt, setCustomAt] = useState(() => {
    const d = new Date(Date.now() + 15 * 60_000);
    d.setSeconds(1, 0);
    return toDatetimeLocalValue(d);
  });
  const [saveLog, setSaveLog] = useState(true);

  // Roster de la liga seleccionada (sin Taxi/IR)
  const [roster, setRoster] = useState<RosterPlayer[] | null>(null);
  const [rosterErr, setRosterErr] = useState('');

  // Formulario de nueva fila
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [picked, setPicked] = useState<SearchHit | null>(null);
  const [dropId, setDropId] = useState('');
  const [slot, setSlot] = useState('');
  const [note, setNote] = useState('');
  const [showJson, setShowJson] = useState(false);

  const loadedDisk = useRef(false);
  const searchTimer = useRef<number | null>(null);
  const toastTimer = useRef<number | null>(null);

  const league = useMemo(
    () => leagues.find((l) => l.league_id === leagueId) ?? leagues[0] ?? null,
    [leagues, leagueId],
  );
  const freeSlots = league?.roster_space?.free ?? 0;
  const sundayInfo = useMemo(() => nextSundayPreview(), []);

  function notify(msg: string) {
    setToast(msg);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 3200);
  }

  useEffect(() => {
    if (!leagueId && defaultLeagueId) setLeagueId(defaultLeagueId);
  }, [leagueId, defaultLeagueId]);

  useEffect(() => {
    if (!active || loadedDisk.current) return;
    loadedDisk.current = true;
    void api.scheduledQueue()
      .then((res) => {
        setSavedPath(res.path || '');
        if (res.queue && res.queue.league_id) {
          setLeagueId(res.queue.league_id);
          setItems(res.queue.items ?? []);
          setHasDiskFile(true);
          setDirty(false);
        }
      })
      .catch(() => { /* empezar vacío */ });
  }, [active]);

  useEffect(() => {
    if (!active || !leagueId) return;
    setRoster(null);
    setRosterErr('');
    setDropId('');
    void api.roster(leagueId)
      .then((r) => {
        const locked = new Set([...(r.taxi ?? []), ...(r.reserve ?? [])]);
        setRoster((r.players ?? []).filter((p) => !locked.has(p.player_id)));
      })
      .catch((e: unknown) => {
        setRoster([]);
        setRosterErr(textoDeError(e, codigoDe(e)));
      });
  }, [active, leagueId]);

  function onQueryChange(val: string) {
    setQuery(val);
    setPicked(null);
    if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
    const trimmed = val.trim();
    if (trimmed.length < 2) {
      setHits([]);
      return;
    }
    searchTimer.current = window.setTimeout(() => {
      void api.search(trimmed)
        .then((res) => setHits(res))
        .catch(() => setHits([]));
    }, 180);
  }

  function bumpMinutes(mins: number) {
    const d = new Date(Date.now() + mins * 60_000);
    d.setSeconds(1, 0);
    setCustomAt(toDatetimeLocalValue(d));
    setMode('custom');
  }

  function addItem() {
    if (!picked) {
      notify('Elige un jugador de la búsqueda.');
      return;
    }
    if (!dropId && freeSlots <= 0) {
      notify('Sin espacios libres: elige a quién sacar de tu roster.');
      return;
    }
    if (items.some((x) => x.add === picked.player_id)) {
      notify(`${picked.name} ya está en tu cola.`);
      return;
    }
    const dropObj = (roster ?? []).find((p) => p.player_id === dropId);
    const next: ScheduledQueueItem = {
      add: picked.player_id,
      drop: dropId,
      slot: slot.trim(),
      note: note.trim(),
      add_name: picked.name,
      drop_name: dropObj?.name ?? '',
    };
    setItems((prev) => [...prev, next]);
    setDirty(true);
    setPicked(null);
    setQuery('');
    setHits([]);
    setNote('');
    notify(`Agregado #${items.length + 1}: +${picked.name}`);
  }

  function move(idx: number, delta: -1 | 1) {
    const target = idx + delta;
    if (target < 0 || target >= items.length) return;
    setItems((prev) => {
      const copy = [...prev];
      const [row] = copy.splice(idx, 1);
      copy.splice(target, 0, row);
      return copy;
    });
    setDirty(true);
  }

  function remove(idx: number) {
    setItems((prev) => prev.filter((_, i) => i !== idx));
    setDirty(true);
  }

  const queueObj: ScheduledQueue = useMemo(
    () => ({ league_id: leagueId, items }),
    [leagueId, items],
  );
  const queueJson = useMemo(() => JSON.stringify(queueObj, null, 2), [queueObj]);

  async function saveToDisk() {
    if (!leagueId || items.length === 0) {
      notify('Agrega al menos un jugador antes de guardar.');
      return;
    }
    setSaving(true);
    try {
      const res = await api.saveScheduledQueue(queueObj);
      setSavedPath(res.path);
      setHasDiskFile(true);
      setDirty(false);
      notify(`Cola guardada en disco (${res.count} fila${res.count === 1 ? '' : 's'}).`);
    } catch (e: unknown) {
      notify(textoDeError(e, codigoDe(e)));
    } finally {
      setSaving(false);
    }
  }

  function downloadJson() {
    if (!leagueId || items.length === 0) return;
    const blob = new Blob([queueJson + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const slug = (league?.name || leagueId).replace(/[^a-zA-Z0-9_-]+/g, '_');
    a.href = url;
    a.download = `sunday_queue_${slug}.json`;
    a.click();
    URL.revokeObjectURL(url);
    notify('JSON descargado.');
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      notify(`${label} copiado.`);
    } catch {
      notify('No pude copiar al portapapeles.');
    }
  }

  // Grupos existentes en la cola para chips de 1 clic
  const existingSlots = useMemo(
    () => Array.from(new Set(items.map((x) => x.slot).filter(Boolean))),
    [items],
  );

  // Detectar filas fallback (mismo slot o mismo drop que una fila anterior)
  const fallbackFlags = useMemo(() => {
    const seenSlots = new Set<string>();
    const seenDrops = new Set<string>();
    return items.map((it) => {
      const isFb = (!!it.slot && seenSlots.has(it.slot))
        || (!!it.drop && seenDrops.has(it.drop));
      if (it.slot) seenSlots.add(it.slot);
      if (it.drop) seenDrops.add(it.drop);
      return isFb;
    });
  }, [items]);

  const queueArg = savedPath ? `"${savedPath}"` : 'data/sunday_queue.json';
  const atCli = toCliAt(customAt);
  const logFlag = saveLog ? ' --log-file data/sunday_pickup.log' : '';

  const cmdDry = `.\\.venv\\Scripts\\python.exe scripts/scheduled_pickup.py --queue ${queueArg}`
    + (mode === 'custom' && atCli ? ` --at "${atCli}"` : '')
    + ' --now';

  const cmdArm = `.\\.venv\\Scripts\\python.exe scripts/scheduled_pickup.py --queue ${queueArg}`
    + (mode === 'custom' && atCli ? ` --at "${atCli}"` : '')
    + ` --arm${logFlag}`;

  const needsSave = items.length > 0 && (dirty || !hasDiskFile);

  return (
    <>
      <div className="sched-grid">
        {/* COLUMNA IZQUIERDA: Paso 1 (Liga y horario) + Paso 2 (Agregar) */}
        <div>
          <div className="panel">
            <h3 className="sched-step">
              <span className="sched-num">1</span>
              Liga y horario de disparo
            </h3>

            <div className="sched-field">
              <label>Liga</label>
              <select
                value={leagueId}
                onChange={(e) => {
                  setLeagueId(e.target.value);
                  setItems([]);
                  setDirty(true);
                }}
              >
                {leagues.map((l) => (
                  <option key={l.league_id} value={l.league_id}>
                    {l.name} · {l.mode} · espacios libres {l.roster_space?.free ?? 0}
                  </option>
                ))}
              </select>
            </div>

            <div className="sched-field" style={{ marginBottom: 8 }}>
              <label>¿Cuándo quieres que dispare?</label>
              <div className="tabs" style={{ marginBottom: 8 }}>
                <button
                  type="button"
                  className={mode === 'sunday' ? 'active' : ''}
                  onClick={() => setMode('sunday')}
                >
                  Domingo 00:00:01 Pacific
                </button>
                <button
                  type="button"
                  className={mode === 'custom' ? 'active' : ''}
                  onClick={() => setMode('custom')}
                >
                  Hora personalizada
                </button>
              </div>

              {mode === 'sunday' ? (
                <div className="sched-timebox">
                  <span><b>Pacífico:</b> {sundayInfo.pacific}</span>
                  <span className="muted"><b>Tu hora local:</b> {sundayInfo.local}</span>
                </div>
              ) : (
                <>
                  <input
                    type="datetime-local"
                    step={1}
                    value={customAt}
                    onChange={(e) => setCustomAt(e.target.value)}
                  />
                  <div className="sched-chips">
                    <button type="button" className="sched-chip" onClick={() => bumpMinutes(5)}>+5 min</button>
                    <button type="button" className="sched-chip" onClick={() => bumpMinutes(15)}>+15 min</button>
                    <button type="button" className="sched-chip" onClick={() => bumpMinutes(30)}>+30 min</button>
                    <button type="button" className="sched-chip" onClick={() => bumpMinutes(60)}>+1 hora</button>
                  </div>
                </>
              )}
            </div>

            <label className="sched-inline" style={{ fontSize: 12, color: 'var(--muted)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={saveLog}
                onChange={(e) => setSaveLog(e.target.checked)}
              />
              Guardar log de la corrida en <code>data/sunday_pickup.log</code>
            </label>
          </div>

          <div className="panel">
            <h3 className="sched-step">
              <span className="sched-num">2</span>
              Agregar jugador a la cola
            </h3>

            <div className="sched-field">
              <label>Jugador a agregar (búsqueda local instantánea)</label>
              {picked ? (
                <div className="sched-picked">
                  <Avatar pid={picked.player_id} name={picked.name} />
                  <PosChip pos={picked.pos} />
                  <span style={{ flex: 1 }}>
                    <strong>{picked.name}</strong>{' '}
                    <small className="muted">{picked.team || 'FA'} · #{picked.player_id}</small>
                  </span>
                  <button
                    type="button"
                    className="iconbtn"
                    title="Cambiar jugador"
                    onClick={() => { setPicked(null); setQuery(''); }}
                  >×</button>
                </div>
              ) : (
                <>
                  <input
                    placeholder="Escribe nombre (ej. Trey Benson, Rico Dowdle…)"
                    value={query}
                    onChange={(e) => onQueryChange(e.target.value)}
                  />
                  {hits.length > 0 && (
                    <div className="sched-hits">
                      {hits.map((h) => (
                        <div
                          key={h.player_id}
                          className="sched-hit"
                          onClick={() => { setPicked(h); setHits([]); }}
                        >
                          <Avatar pid={h.player_id} name={h.name} />
                          <PosChip pos={h.pos} />
                          <span style={{ flex: 1 }}>
                            {h.name} <small className="muted">{h.team || 'FA'}</small>
                          </span>
                          <small className="muted">#{h.player_id}</small>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="sched-field">
              <label>¿A quién sacas de tu roster? (Taxi/IR filtrados)</label>
              <select value={dropId} onChange={(e) => setDropId(e.target.value)}>
                {freeSlots > 0 ? (
                  <option value="">nadie (usar espacio libre — tienes {freeSlots})</option>
                ) : (
                  <option value="">{roster === null ? 'leyendo tu roster…' : 'elige a quién sacar…'}</option>
                )}
                {(roster ?? []).map((p) => (
                  <option key={p.player_id} value={p.player_id}>
                    {p.name}{p.pos ? ` · ${p.pos}` : ''}
                  </option>
                ))}
              </select>
              {rosterErr && <small className="muted">{rosterErr}</small>}
            </div>

            <div className="sched-two">
              <div className="sched-field" style={{ marginBottom: 0 }}>
                <label title="Filas con el mismo grupo o mismo drop actúan como fallback">
                  Grupo / fallback (opcional)
                </label>
                <input
                  placeholder="ej. rb1, k, flex"
                  value={slot}
                  onChange={(e) => setSlot(e.target.value)}
                />
                {existingSlots.length > 0 && (
                  <div className="sched-chips">
                    {existingSlots.map((s) => (
                      <button
                        key={s}
                        type="button"
                        className={`sched-chip${slot === s ? ' on' : ''}`}
                        onClick={() => setSlot(s)}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="sched-field" style={{ marginBottom: 0 }}>
                <label>Nota (opcional)</label>
                <input
                  placeholder="ej. plan B si me ganan"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </div>
            </div>

            <div className="sched-foot">
              <small className="muted">
                Mismo grupo o mismo drop = fallback automático contra campers.
              </small>
              <button
                type="button"
                className="primary"
                onClick={addItem}
                disabled={!picked || (!dropId && freeSlots <= 0)}
              >
                + Agregar a la cola
              </button>
            </div>
          </div>
        </div>

        {/* COLUMNA DERECHA: Cola de prioridad + Paso 3 (Probar y ejecutar) */}
        <div>
          <div className="panel">
            <div className="sched-cmd-head" style={{ marginBottom: 10 }}>
              <h3 className="sched-step" style={{ margin: 0 }}>
                Cola de prioridad ({items.length})
                {dirty && <span className="badge warn">sin guardar</span>}
                {!dirty && hasDiskFile && items.length > 0 && (
                  <span className="badge ok">guardada</span>
                )}
              </h3>
              {items.length > 0 && (
                <button
                  type="button"
                  onClick={() => { setItems([]); setDirty(true); }}
                >
                  vaciar
                </button>
              )}
            </div>

            {items.length === 0 ? (
              <div className="emptystate">
                <small className="muted">
                  Tu cola está vacía. Agrega jugadores en el Paso 2 y ordénalos aquí.
                </small>
              </div>
            ) : (
              items.map((it, idx) => (
                <div key={`${it.add}-${idx}`} className="row">
                  <span className="badge claim" style={{ minWidth: 28, textAlign: 'center' }}>
                    #{idx + 1}
                  </span>
                  <Avatar pid={it.add} name={it.add_name || it.add} />
                  <span className="grow">
                    <span className="add">+{it.add_name || it.add}</span>{' '}
                    {it.drop ? (
                      <small className="drop">−{it.drop_name || it.drop}</small>
                    ) : (
                      <small className="muted">sin drop</small>
                    )}{' '}
                    {it.slot && <span className="badge">{it.slot}</span>}{' '}
                    {fallbackFlags[idx] && (
                      <small className="muted" title="Se intenta solo si falla una prioridad anterior del mismo grupo o drop">
                        (fallback)
                      </small>
                    )}
                    {it.note && <div className="sub">{it.note}</div>}
                  </span>
                  <button
                    type="button"
                    className="iconbtn"
                    disabled={idx === 0}
                    title="Subir prioridad"
                    onClick={() => move(idx, -1)}
                  >↑</button>
                  <button
                    type="button"
                    className="iconbtn"
                    disabled={idx === items.length - 1}
                    title="Bajar prioridad"
                    onClick={() => move(idx, 1)}
                  >↓</button>
                  <button
                    type="button"
                    className="iconbtn"
                    title="Quitar"
                    onClick={() => remove(idx)}
                  >×</button>
                </div>
              ))
            )}

            <div className="sched-foot">
              <button
                type="button"
                className="primary"
                disabled={saving || items.length === 0}
                onClick={() => void saveToDisk()}
              >
                {saving ? 'guardando…' : 'Guardar cola en disco'}
              </button>
              <div className="sched-inline">
                <button type="button" disabled={items.length === 0} onClick={downloadJson}>
                  Descargar JSON
                </button>
                <button
                  type="button"
                  disabled={items.length === 0}
                  onClick={() => void copyText(queueJson, 'JSON')}
                >
                  Copiar JSON
                </button>
                <button type="button" onClick={() => setShowJson((v) => !v)}>
                  {showJson ? 'Ocultar' : 'Ver JSON'}
                </button>
              </div>
            </div>

            {showJson && (
              <pre
                style={{
                  marginTop: 10, padding: 10, background: 'var(--bg)',
                  borderRadius: 8, overflowX: 'auto', fontSize: 12,
                  border: '1px solid var(--line)',
                }}
              >
                {queueJson}
              </pre>
            )}
          </div>

          <div className="panel">
            <h3 className="sched-step">
              <span className="sched-num">3</span>
              Probar y ejecutar en PowerShell
            </h3>

            {needsSave && (
              <div className="sched-warn">
                <span>Tienes cambios sin guardar en disco.</span>
                <button
                  type="button"
                  className="primary"
                  disabled={saving}
                  onClick={() => void saveToDisk()}
                >
                  Guardar ahora
                </button>
              </div>
            )}

            <div className="sched-cmd">
              <div className="sched-cmd-head">
                <small className="muted">
                  <b>A) Chequeo en seco</b> — valida JWT, liga y drops ahora (0 cambios reales)
                </small>
                <button
                  type="button"
                  disabled={items.length === 0}
                  onClick={() => void copyText(cmdDry, 'Comando dry-run')}
                >
                  Copiar
                </button>
              </div>
              <code>{cmdDry}</code>
            </div>

            <div className="sched-cmd" style={{ marginBottom: 0, borderColor: 'var(--green)' }}>
              <div className="sched-cmd-head">
                <small>
                  <b>B) Armar disparo real</b> —{' '}
                  <span className="muted">
                    {mode === 'sunday'
                      ? 'domingo 00:00:01 Pacific (pre-vuelo T−90s)'
                      : `hora exacta ${atCli || '(elige arriba)'} (pre-vuelo T−90s)`}
                  </span>
                </small>
                <button
                  type="button"
                  className="primary"
                  disabled={items.length === 0 || (mode === 'custom' && !atCli)}
                  onClick={() => void copyText(cmdArm, 'Comando armado')}
                >
                  Copiar armado
                </button>
              </div>
              <code>{cmdArm}</code>
            </div>
          </div>
        </div>
      </div>

      {toast && <div className="toast">{toast}</div>}
    </>
  );
}
