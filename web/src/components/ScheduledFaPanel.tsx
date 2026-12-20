import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  codigoDe,
  textoDeError,
  type ScheduledQueue,
  type ScheduledQueueItem,
} from '../api';
import type { League } from '../types';
import type { FA } from './FreeAgentsPanel';
import { Avatar, PosChip } from './PlayerBits';

interface RosterPlayer {
  player_id: string;
  name: string;
  pos?: string;
  team?: string;
  taxiOrIr?: boolean;
  starter?: boolean;
  kickoffMs?: number;
}

type ScheduleMode = 'sunday' | 'custom';

const ALL_TABS = ['ALL', 'QB', 'RB', 'WR', 'TE', 'K', 'DEF'];

function tabsFor(positions?: string[] | null): string[] {
  if (!positions || !positions.length) return ALL_TABS;
  const rpos = positions.map((p) => String(p).toUpperCase());
  const out = ['ALL'];
  for (const t of ['QB', 'RB', 'WR', 'TE', 'K']) {
    if (rpos.includes(t)) out.push(t);
  }
  if (rpos.includes('DEF') || rpos.includes('DST')) out.push('DEF');
  return out;
}

function toDatetimeLocalValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

function toCliAt(val: string): string {
  const clean = (val || '').trim().replace('T', ' ');
  if (!clean) return '';
  return clean.length === 16 ? `${clean}:01` : clean;
}

function nextSundayPreview(): { pacific: string; local: string; ms: number } {
  const now = new Date();
  const fmtParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmtParts.formatToParts(now).map((p) => [p.type, p.value]));
  const wdMap: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  const wd = wdMap[parts.weekday] ?? 0;
  let addDays = (6 - wd + 7) % 7;
  if (addDays === 0 && (Number(parts.hour) > 0 || Number(parts.minute) > 0 || Number(parts.second) >= 1)) {
    addDays = 7;
  }
  const baseUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + addDays, 8, 0, 1);
  const cand = new Date(baseUtc);
  const checkH = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles', hour: '2-digit', hour12: false,
    }).format(cand),
  );
  const exact = checkH === 1 ? new Date(baseUtc - 3600_000) : cand;
  const pacific = new Intl.DateTimeFormat('es-MX', {
    timeZone: 'America/Los_Angeles',
    weekday: 'short', day: 'numeric', month: 'short',
    hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
  }).format(exact);
  const local = exact.toLocaleString('es-MX', {
    weekday: 'short', day: 'numeric', month: 'short',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  return { pacific, local, ms: exact.getTime() };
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

  // Horario
  const [mode, setMode] = useState<ScheduleMode>('sunday');
  const [customAt, setCustomAt] = useState(() => {
    const d = new Date(Date.now() + 15 * 60_000);
    d.setSeconds(1, 0);
    return toDatetimeLocalValue(d);
  });
  const [saveLog, setSaveLog] = useState(true);

  // Lista real de Agentes Libres (misma fuente que Mis Ligas)
  const [faQuery, setFaQuery] = useState('');
  const [faPos, setFaPos] = useState('ALL');
  const [faSort, setFaSort] = useState<'proj' | 'rank'>('proj');
  const [faList, setFaList] = useState<FA[]>([]);
  const [faLoading, setFaLoading] = useState(false);
  const [faErr, setFaErr] = useState('');

  // Roster real de la liga
  const [roster, setRoster] = useState<RosterPlayer[] | null>(null);
  const [benchLock, setBenchLock] = useState(false);
  const [rosterErr, setRosterErr] = useState('');

  // Compositor rápido al hacer clic en un agente libre
  const [picked, setPicked] = useState<FA | null>(null);
  const [dropId, setDropId] = useState('');
  const [slot, setSlot] = useState('');
  const [note, setNote] = useState('');
  const [showJson, setShowJson] = useState(false);

  const loadedDisk = useRef(false);
  const faTimer = useRef<number | null>(null);
  const faSeq = useRef(0);
  const toastTimer = useRef<number | null>(null);

  const league = useMemo(
    () => leagues.find((l) => l.league_id === leagueId) ?? leagues[0] ?? null,
    [leagues, leagueId],
  );
  const freeSlots = league?.roster_space?.free ?? 0;
  const posTabs = useMemo(() => tabsFor(league?.roster_positions), [league?.roster_positions]);
  const sundayInfo = useMemo(() => nextSundayPreview(), []);

  function notify(msg: string) {
    setToast(msg);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 3200);
  }

  useEffect(() => {
    if (!leagueId && defaultLeagueId) setLeagueId(defaultLeagueId);
  }, [leagueId, defaultLeagueId]);

  // Cargar cola guardada en disco al abrir la pestaña por primera vez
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

  // Cargar Agentes Libres reales de la liga (reusa cache 30s del backend)
  async function loadFreeAgents(q = faQuery, p = faPos, s = faSort, seq = faSeq.current, fresh = false) {
    if (!leagueId) return;
    setFaLoading(true);
    try {
      const r = await api.freeAgents(leagueId, q, p === 'ALL' ? '' : p, 30, s, fresh);
      if (faSeq.current !== seq) return;
      setFaErr('');
      setFaList(r);
    } catch (e: unknown) {
      if (faSeq.current !== seq) return;
      setFaErr(s === 'proj'
        ? `sin proyecciones: ${textoDeError(e, codigoDe(e))} — cambia a Rank.`
        : textoDeError(e, codigoDe(e)));
      setFaList([]);
    } finally {
      if (faSeq.current === seq) setFaLoading(false);
    }
  }

  function queueFaLoad(q: string, p: string, s: 'proj' | 'rank' = faSort) {
    if (faTimer.current !== null) window.clearTimeout(faTimer.current);
    const seq = ++faSeq.current;
    faTimer.current = window.setTimeout(() => { void loadFreeAgents(q, p, s, seq); }, 250);
  }

  // Cargar roster + agentes libres al activar o cambiar de liga
  useEffect(() => {
    if (!active || !leagueId) return;
    setRoster(null);
    setRosterErr('');
    setPicked(null);
    setDropId('');
    setFaQuery('');
    setFaPos('ALL');
    faSeq.current += 1;
    void loadFreeAgents('', 'ALL', faSort, faSeq.current, false);
    void api.roster(leagueId)
      .then((r) => {
        const taxiIr = new Set([...(r.taxi ?? []), ...(r.reserve ?? [])]);
        const starters = new Set(r.starters ?? []);
        const kickoffs = r.kickoffs ?? {};
        setBenchLock(Boolean(r.bench_lock));
        setRoster((r.players ?? []).map((p) => ({
          ...p,
          taxiOrIr: taxiIr.has(p.player_id),
          starter: starters.has(p.player_id),
          kickoffMs: kickoffs[p.player_id] ?? 0,
        })));
      })
      .catch((e: unknown) => {
        setRoster([]);
        setRosterErr(textoDeError(e, codigoDe(e)));
      });
    return () => {
      if (faTimer.current !== null) window.clearTimeout(faTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, leagueId]);

  function bumpMinutes(mins: number) {
    const d = new Date(Date.now() + mins * 60_000);
    d.setSeconds(1, 0);
    setCustomAt(toDatetimeLocalValue(d));
    setMode('custom');
  }

  function pickFa(fa: FA) {
    setPicked(fa);
    if (!slot && fa.pos) setSlot(fa.pos.toLowerCase());
  }

  function addItem() {
    if (!picked) return;
    if (!dropId && freeSlots <= 0) {
      notify('Sin espacios libres: elige un jugador de tu roster para sacar.');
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
      notify(`Cola guardada (${res.count} fila${res.count === 1 ? '' : 's'}).`);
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

  const targetMs = useMemo(() => {
    if (mode === 'sunday') return sundayInfo.ms;
    const parsed = Date.parse(customAt);
    return Number.isFinite(parsed) ? parsed : Date.now();
  }, [mode, sundayInfo.ms, customAt]);

  function dropLockReason(p: RosterPlayer): string {
    if (p.taxiOrIr) return 'Taxi/IR';
    if (p.kickoffMs && p.kickoffMs <= targetMs && (p.starter || benchLock)) return 'Jugó';
    return '';
  }

  const queuedIds = useMemo(() => new Set(items.map((x) => x.add)), [items]);
  const existingSlots = useMemo(
    () => Array.from(new Set(items.map((x) => x.slot).filter(Boolean))),
    [items],
  );
  const rosterById = useMemo(
    () => new Map((roster ?? []).map((p) => [p.player_id, p])),
    [roster],
  );
  const droppableRoster = useMemo(
    () => (roster ?? []).filter((p) => !dropLockReason(p)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roster, targetMs, benchLock],
  );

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
      {/* Barra superior: Liga + Horario */}
      <div className="panel">
        <div className="sched-bar">
          <div>
            <h3 className="sched-step">
              <span className="sched-num">1</span>
              Liga
            </h3>
            <div className="sched-field" style={{ marginBottom: 6 }}>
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
                    {l.name} · {l.mode} · libres {l.roster_space?.free ?? 0}
                  </option>
                ))}
              </select>
            </div>
            {league && (
              <small className="muted">
                <span className={`badge ${league.mode}`}>{league.mode}</span>{' '}
                {league.record} · libres <b>{freeSlots}</b>
              </small>
            )}
          </div>

          <div>
            <h3 className="sched-step">
              <span className="sched-num">2</span>
              Horario
            </h3>
            <div className="tabs" style={{ marginBottom: 8 }}>
              <button
                type="button"
                className={mode === 'sunday' ? 'active' : ''}
                onClick={() => setMode('sunday')}
              >
                Domingo 00:00 PST
              </button>
              <button
                type="button"
                className={mode === 'custom' ? 'active' : ''}
                onClick={() => setMode('custom')}
              >
                Hora exacta
              </button>
            </div>

            {mode === 'sunday' ? (
              <div className="sched-timebox">
                <span><b>PST:</b> {sundayInfo.pacific}</span>
                <span className="muted"><b>Local:</b> {sundayInfo.local}</span>
              </div>
            ) : (
              <div className="sched-field" style={{ marginBottom: 6 }}>
                <input
                  type="datetime-local"
                  step={1}
                  value={customAt}
                  onChange={(e) => setCustomAt(e.target.value)}
                />
                <div className="sched-chips">
                  <button type="button" className="sched-chip" onClick={() => bumpMinutes(5)}>+5m</button>
                  <button type="button" className="sched-chip" onClick={() => bumpMinutes(15)}>+15m</button>
                  <button type="button" className="sched-chip" onClick={() => bumpMinutes(30)}>+30m</button>
                  <button type="button" className="sched-chip" onClick={() => bumpMinutes(60)}>+1h</button>
                </div>
              </div>
            )}

            <label className="sched-inline" style={{ fontSize: 12, color: 'var(--muted)', cursor: 'pointer', marginTop: 6 }}>
              <input
                type="checkbox"
                checked={saveLog}
                onChange={(e) => setSaveLog(e.target.checked)}
              />
              Guardar log
            </label>
          </div>
        </div>
      </div>

      {/* Área principal en 2 columnas: Agentes Libres | Compositor + Cola + Roster + Ejecutar */}
      <div className="sched-grid">
        <div className="panel">
          <div className="sched-cmd-head" style={{ marginBottom: 8 }}>
            <h3 style={{ margin: 0 }}>Agentes libres</h3>
            <button
              type="button"
              className="iconbtn"
              title="Refrescar"
              disabled={faLoading}
              onClick={() => {
                faSeq.current += 1;
                void loadFreeAgents(faQuery, faPos, faSort, faSeq.current, true);
              }}
            >
              ↻
            </button>
          </div>

          <div className="sched-field" style={{ marginBottom: 8 }}>
            <input
              placeholder="Buscar…"
              value={faQuery}
              onChange={(e) => {
                setFaQuery(e.target.value);
                queueFaLoad(e.target.value, faPos, faSort);
              }}
            />
          </div>

          <div className="tabs" style={{ marginBottom: 8 }}>
            {posTabs.map((t) => (
              <button
                key={t}
                type="button"
                className={faPos === t ? 'active' : ''}
                onClick={() => {
                  setFaPos(t);
                  faSeq.current += 1;
                  void loadFreeAgents(faQuery, t, faSort, faSeq.current);
                }}
              >
                {t}
              </button>
            ))}
          </div>

          <div className="tabs" style={{ marginBottom: 10 }}>
            {(['proj', 'rank'] as const).map((s) => (
              <button
                key={s}
                type="button"
                className={faSort === s ? 'active' : ''}
                onClick={() => {
                  setFaSort(s);
                  faSeq.current += 1;
                  void loadFreeAgents(faQuery, faPos, s, faSeq.current);
                }}
              >
                {s === 'proj' ? 'Proy ↓' : 'Rank'}
              </button>
            ))}
          </div>

          {faLoading && <div className="loadbar"><div /></div>}
          {faErr && <div style={{ marginBottom: 8 }}><small className="muted">{faErr}</small></div>}

          <div className="sched-fa-list">
            {faList.map((p) => {
              const inQueue = queuedIds.has(p.player_id);
              const isPicked = picked?.player_id === p.player_id;
              const estado = p.waiver_state ?? (p.on_waivers ? 'locked' : 'free');
              return (
                <div
                  key={p.player_id}
                  className={`sched-fa-row${isPicked ? ' sel' : ''}`}
                >
                  <Avatar pid={p.player_id} name={p.name} />
                  <div className="nm">
                    <div className="nm-top">
                      {p.name}{' '}
                      {p.inj ? <span className="badge bad">{p.inj}</span> : null}
                    </div>
                    <div className="nm-sub">
                      {p.pos} · {p.team}{p.opp ? ` vs ${p.opp}` : ''}
                    </div>
                  </div>
                  <span className="pts" title="Puntos proyectados con el scoring de tu liga">
                    {p.proj != null ? p.proj.toFixed(1) : '·'}
                  </span>
                  <span
                    className={`badge ${estado === 'free' ? 'ok' : 'claim'}`}
                    style={{ textAlign: 'center' }}
                    title={p.waiver_detail || (estado === 'free' ? 'agente libre' : 'en waivers')}
                  >
                    {estado === 'free' ? '+' : 'W'}
                  </span>
                  {inQueue ? (
                    <span className="badge ok">en cola</span>
                  ) : (
                    <button
                      type="button"
                      className={isPicked ? 'primary' : ''}
                      onClick={() => pickFa(p)}
                    >
                      {isPicked ? 'elegido' : '+ Cola'}
                    </button>
                  )}
                </div>
              );
            })}
            {!faLoading && faList.length === 0 && (
              <small className="muted">Sin agentes libres para ese filtro.</small>
            )}
          </div>
        </div>

        {/* DERECHA: Compositor rápido + Cola de prioridad + Mi Roster + Comandos */}
        <div>
          {/* Compositor cuando eliges un agente libre */}
          {picked && (
            <div className="sched-composer">
              <div className="sched-cmd-head" style={{ marginBottom: 8 }}>
                <div className="sched-inline">
                  <Avatar pid={picked.player_id} name={picked.name} />
                  <PosChip pos={picked.pos} />
                  <strong>+{picked.name}</strong>
                  <small className="muted">
                    {picked.team}{picked.proj != null ? ` · ${picked.proj.toFixed(1)} pts` : ''}
                  </small>
                </div>
                <button
                  type="button"
                  className="iconbtn"
                  title="Cancelar selección"
                  onClick={() => setPicked(null)}
                >×</button>
              </div>

              <div className="sched-field">
                <label>Drop</label>
                <select value={dropId} onChange={(e) => setDropId(e.target.value)}>
                  {freeSlots > 0 ? (
                    <option value="">Sin drop</option>
                  ) : (
                    <option value="">{roster === null ? 'Cargando…' : 'Elegir drop…'}</option>
                  )}
                  {droppableRoster.map((p) => (
                    <option key={p.player_id} value={p.player_id}>
                      {p.name}{p.pos ? ` · ${p.pos}` : ''}{p.starter ? ' · Starter' : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sched-two">
                <div className="sched-field" style={{ marginBottom: 0 }}>
                  <label>Grupo</label>
                  <input
                    placeholder="rb, k, flex"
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
                  <label>Nota</label>
                  <input
                    placeholder="opcional"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </div>
              </div>

              <div className="sched-foot" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="primary"
                  disabled={!dropId && freeSlots <= 0}
                  onClick={addItem}
                >
                  Agregar
                </button>
              </div>
            </div>
          )}

          {/* Cola */}
          <div className="panel">
            <div className="sched-cmd-head" style={{ marginBottom: 10 }}>
              <h3 className="sched-step" style={{ margin: 0 }}>
                Cola ({items.length})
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
                <small className="muted">Sin movimientos.</small>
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
                    {fallbackFlags[idx] && <span className="badge claim">fallback</span>}{' '}
                    {it.drop && (() => {
                      const rp = rosterById.get(it.drop);
                      const reason = rp ? dropLockReason(rp) : '';
                      return reason ? <span className="badge warn">drop: {reason}</span> : null;
                    })()}
                    {it.note && <div className="sub">{it.note}</div>}
                  </span>
                  <button
                    type="button"
                    className="iconbtn"
                    disabled={idx === 0}
                    title="Subir"
                    onClick={() => move(idx, -1)}
                  >↑</button>
                  <button
                    type="button"
                    className="iconbtn"
                    disabled={idx === items.length - 1}
                    title="Bajar"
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
                {saving ? 'Guardando…' : 'Guardar'}
              </button>
              <div className="sched-inline">
                <button type="button" disabled={items.length === 0} onClick={downloadJson}>
                  Descargar
                </button>
                <button
                  type="button"
                  disabled={items.length === 0}
                  onClick={() => void copyText(queueJson, 'JSON')}
                >
                  Copiar JSON
                </button>
                <button type="button" onClick={() => setShowJson((v) => !v)}>
                  {showJson ? 'Ocultar' : 'JSON'}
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

          {/* Mi roster */}
          <div className="panel">
            <div className="sched-cmd-head" style={{ marginBottom: 8 }}>
              <h3 style={{ margin: 0 }}>Mi roster ({roster?.length ?? 0})</h3>
            </div>
            {rosterErr && <small className="muted">{rosterErr}</small>}
            <div className="sched-roster-list">
              {(roster ?? []).map((p) => {
                const isDrop = dropId === p.player_id;
                const lockReason = dropLockReason(p);
                return (
                  <div
                    key={p.player_id}
                    className={`sched-roster-row${isDrop ? ' sel' : ''}${lockReason ? ' locked' : ''}`}
                  >
                    <PosChip pos={p.pos} />
                    <Avatar pid={p.player_id} name={p.name} />
                    <span style={{ flex: 1 }}>
                      {p.name} <small className="muted">{p.team}</small>
                    </span>
                    {!lockReason && p.starter && <span className="badge claim">Starter</span>}
                    {lockReason ? (
                      <span className="badge">{lockReason}</span>
                    ) : picked ? (
                      <button
                        type="button"
                        className={isDrop ? 'danger' : ''}
                        onClick={() => setDropId(p.player_id)}
                      >
                        {isDrop ? 'Drop ✓' : 'Drop'}
                      </button>
                    ) : null}
                  </div>
                );
              })}
              {roster !== null && roster.length === 0 && (
                <small className="muted">Sin datos.</small>
              )}
            </div>
          </div>

          {/* Ejecutar */}
          <div className="panel">
            <h3 className="sched-step">
              <span className="sched-num">3</span>
              Ejecutar
            </h3>

            {needsSave && (
              <div className="sched-warn">
                <span>Cambios sin guardar.</span>
                <button
                  type="button"
                  className="primary"
                  disabled={saving}
                  onClick={() => void saveToDisk()}
                >
                  Guardar
                </button>
              </div>
            )}

            <div className="sched-cmd">
              <div className="sched-cmd-head">
                <small className="muted"><b>Dry-run</b></small>
                <button
                  type="button"
                  disabled={items.length === 0}
                  onClick={() => void copyText(cmdDry, 'Dry-run')}
                >
                  Copiar
                </button>
              </div>
              <code>{cmdDry}</code>
            </div>

            <div className="sched-cmd" style={{ marginBottom: 0, borderColor: 'var(--green)' }}>
              <div className="sched-cmd-head">
                <small>
                  <b>Armado</b>{' '}
                  <span className="muted">
                    · {mode === 'sunday' ? 'dom 00:00 PST' : (atCli || 'sin hora')}
                  </span>
                </small>
                <button
                  type="button"
                  className="primary"
                  disabled={items.length === 0 || (mode === 'custom' && !atCli)}
                  onClick={() => void copyText(cmdArm, 'Comando')}
                >
                  Copiar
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
