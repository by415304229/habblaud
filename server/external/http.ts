// Eventos de agentes externos (ferramentas sem suporte próprio, ex.: Grok): um script, hook ou wrapper manda o que a
// sessão está fazendo e a fonte dos agentes externos (sources/external/source.ts) leva ao escritório. Como os eventos
// do Codex, só valem vindos do próprio computador (a trava é conferida em http/app.ts); o guard (http/guard.ts) já
// exigiu JSON. scripts/agent-event.mjs manda estes eventos pela linha de comando.
//
//   POST /api/external/events  {tool, toolLabel?, session, event, cwd?, title?, model?, text?, kind?, detail?,
//                               toolName?, input?}: 200 {ok: true} | 400 {error} | 404 {error} (fonte desligada)
//   POST /api/external/transcript  {tool, session, lines}: a conversa, para o terminal (no fim do arquivo)
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import type { ActivityKind, AccountUsage } from '../../shared/types';
import { HttpError, readJson, sendJson } from '../http/app';
import { errMsg, log } from '../log';
import { EXTERNAL_EVENTS, KIND_ICONS, type ExternalEvent, type ExternalEventName, type ExternalLive, type ExternalTranscript } from '../sources/external/source';
import { InvalidRequest, type MessageRegistry } from '../messages/registry';
import { tr } from '../../shared/i18n';

type Rec = Record<string, unknown>;

/** Janelas de uso por envio (POST /api/external/usage): o plano tem poucas. */
const WINDOWS_MAX = 8;
/** Caracteres de um id de sessão. */
const SESSION_MAX = 200;

/** Slug da ferramenta: vira o id da conta. */
const TOOL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Ferramentas que têm fonte própria: os eventos delas vêm dos hooks e dos arquivos, não daqui. */
const RESERVED_TOOLS = new Set(['claude', 'codex']);

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

/** Texto opcional: aparado, vazio = ausente; mais longo que `max` = 400. */
function optStr(r: Rec, key: string, max: number): string | undefined {
  const v = r[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new HttpError(400, tr('{0} precisa ser texto', [key]));
  const s = v.trim();
  if (s.length > max) throw new HttpError(400, tr('{0} passa de {1} caracteres', [key, max]));
  return s || undefined;
}

/** Contador opcional (tokens): número inteiro, finito e não negativo. */
function optCount(r: Record<string, unknown>, key: string): number | undefined {
  const v = r[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new HttpError(400, tr('{0} precisa ser um número inteiro não negativo', [key]));
  return v;
}

/** Valida o corpo de POST /api/external/events. */
export function parseExternalEvent(raw: unknown): ExternalEvent {
  const r = rec(raw);
  if (!r) throw new HttpError(400, tr('esperado um objeto JSON com tool, session e event'));
  const tool = optStr(r, 'tool', 32)?.toLowerCase();
  if (!tool || !TOOL_RE.test(tool)) throw new HttpError(400, tr('tool precisa ser um nome curto com letras minúsculas, números e hífen (ex.: grok)'));
  if (RESERVED_TOOLS.has(tool)) throw new HttpError(400, tr('{0} já tem suporte próprio no Habblaud: use o mod ou os hooks dele', [tool]));
  const session = optStr(r, 'session', 200);
  if (!session) throw new HttpError(400, tr('session é obrigatório (um id estável da sessão)'));
  const event = optStr(r, 'event', 20) as ExternalEventName | undefined;
  if (!event || !(EXTERNAL_EVENTS as readonly string[]).includes(event)) throw new HttpError(400, tr('event precisa ser um destes: {0}', [EXTERNAL_EVENTS.join(', ')]));
  const out: ExternalEvent = { tool, session, event };
  const toolLabel = optStr(r, 'toolLabel', 40);
  if (toolLabel) out.toolLabel = toolLabel;
  const cwd = optStr(r, 'cwd', 4_096);
  if (cwd) {
    if (!isAbsolute(cwd) && !/^[A-Za-z]:[\\/]/.test(cwd)) throw new HttpError(400, tr('cwd precisa ser um caminho absoluto'));
    out.cwd = cwd;
  }
  const title = optStr(r, 'title', 500);
  if (title) out.title = title;
  const model = optStr(r, 'model', 100);
  if (model) out.model = model;
  const text = optStr(r, 'text', 4_000);
  if (text) out.text = text;
  const detail = optStr(r, 'detail', 4_000);
  if (detail) out.detail = detail;
  const kind = optStr(r, 'kind', 20);
  if (kind) {
    if (!(kind in KIND_ICONS)) throw new HttpError(400, tr('kind desconhecido: {0}', [kind]));
    out.kind = kind as ActivityKind;
  }
  const toolName = optStr(r, 'toolName', 100);
  if (toolName) {
    out.toolName = toolName;
    if (r.input !== undefined) out.input = r.input;
  }
  const tokensIn = optCount(r, 'tokensIn');
  if (tokensIn !== undefined) out.tokensIn = tokensIn;
  const tokensOut = optCount(r, 'tokensOut');
  if (tokensOut !== undefined) out.tokensOut = tokensOut;
  return out;
}

/** Trata POST /api/external/events (método e trava já conferidos). */
export async function handleExternalEvent(req: IncomingMessage, res: ServerResponse, live: ExternalLive | undefined): Promise<void> {
  const ev = parseExternalEvent(await readJson(req));
  if (!live) {
    sendJson(res, 404, { error: tr('agentes externos desligados (HABBLAUD_EXTERNAL=0)') });
    return;
  }
  let result;
  try {
    result = live.applyEvent(ev);
  } catch (err) {
    log.warnOnce(`external-event:${errMsg(err)}`, tr('Agentes externos: falha ao aplicar um evento ({0}).', [errMsg(err)]));
    throw err;
  }
  if (result.ok) sendJson(res, 200, { ok: true });
  else sendJson(res, 400, { error: result.error });
}

// ------------------------------------------------------------------ conversa (transcript)
//
//   POST /api/external/transcript  {tool, session, lines: string[]}: 200 {ok: true} | 400 {error} | 404 {error}
//
// Sem isso o terminal não abre para um agente externo. Cada linha é uma de um transcript do Claude Code (o formato
// que sources/terminal.ts lê); quem manda traduz a conversa da sua ferramenta para esse formato.

/** Por pedido: quantas linhas, e quantos caracteres tem cada uma (o corpo inteiro ainda passa por MAX_BODY). */
const LINES_MAX = 200;
const LINE_MAX = 64 * 1024;

/** Valida o corpo de POST /api/external/transcript. */
export function parseExternalTranscript(raw: unknown): ExternalTranscript {
  const r = rec(raw);
  if (!r) throw new HttpError(400, tr('esperado um objeto JSON com tool, session e lines'));
  const tool = optStr(r, 'tool', 32)?.toLowerCase();
  if (!tool || !TOOL_RE.test(tool)) throw new HttpError(400, tr('tool precisa ser um nome curto com letras minúsculas, números e hífen (ex.: grok)'));
  if (RESERVED_TOOLS.has(tool)) throw new HttpError(400, tr('{0} já tem suporte próprio no Habblaud: use o mod ou os hooks dele', [tool]));
  const session = optStr(r, 'session', 200);
  if (!session) throw new HttpError(400, tr('session é obrigatório (um id estável da sessão)'));
  if (!Array.isArray(r.lines) || r.lines.length === 0 || r.lines.length > LINES_MAX) {
    throw new HttpError(400, tr('lines precisa ser uma lista de 1 a {0} linhas', [LINES_MAX]));
  }
  const lines: string[] = [];
  for (const line of r.lines) {
    if (typeof line !== 'string') throw new HttpError(400, tr('cada linha de lines precisa ser texto'));
    // Uma quebra de linha estragaria o JSONL: cada linha do arquivo é um JSON.
    if (line.length > LINE_MAX || /[\r\n]/.test(line)) throw new HttpError(400, tr('linha da conversa inválida (quebra de linha ou mais de {0} caracteres)', [LINE_MAX]));
    lines.push(line);
  }
  return { tool, session, lines };
}

/** Trata POST /api/external/transcript (método e trava já conferidos). */
export async function handleExternalTranscript(req: IncomingMessage, res: ServerResponse, live: ExternalLive | undefined): Promise<void> {
  const t = parseExternalTranscript(await readJson(req));
  if (!live?.appendTranscript) {
    sendJson(res, 404, { error: tr('conversas de agentes externos desligadas') });
    return;
  }
  let result;
  try {
    result = live.appendTranscript(t);
  } catch (err) {
    log.warnOnce(`external-transcript:${errMsg(err)}`, tr('Agentes externos: falha ao guardar a conversa ({0}).', [errMsg(err)]));
    throw err;
  }
  if (result.ok) sendJson(res, 200, { ok: true });
  else sendJson(res, 400, { error: result.error });
}

// ------------------------------------------------------------------ mensagens (o entregador do dispositivo)
//
//   POST /api/external/inbox      {tool, session | sessions, fetch?}: {messages: [{id, session, text}]} — a presença do
//                                 dispositivo e a próxima mensagem de cada sessão
//   POST /api/external/inbox/ack  {tool, session, results: [{id, ok, error?}]}: {ok: true}
//
// Agentes externos (ZCode, dsh…) não têm plugin: as mensagens deles saem pelo reporter que roda no dispositivo deles
// (marca presença a cada poucos segundos e entrega na sessão), pelo entregador do ZCode (uma sessão do próprio ZCode)
// ou pelo gancho de fim de turno dele (busca só quando o agente para). Mesma trava dos eventos: só vêm do próprio
// computador, pelo proxy com a chave. Quem buscou uma mensagem é quem a confirma; ninguém recebe a mesma duas vezes.

/** Sessões por rodada (uma dispositivo tem um punhado). */
const SESSIONS_MAX = 200;

export interface ExternalInboxAsk {
  tool: string;
  sessions: string[];
  fetch: boolean;
}

export function parseExternalInbox(raw: unknown): ExternalInboxAsk {
  const r = rec(raw);
  if (!r) throw new HttpError(400, tr('esperado um objeto JSON com tool, session e fetch'));
  const tool = optStr(r, 'tool', 32)?.toLowerCase();
  if (!tool || !TOOL_RE.test(tool)) throw new HttpError(400, tr('tool precisa ser um nome curto com letras minúsculas, números e hífen (ex.: grok)'));
  const one = optStr(r, 'session', SESSION_MAX);
  let sessions: string[];
  if (one) sessions = [one];
  else if (Array.isArray(r.sessions)) {
    sessions = [];
    for (const s of r.sessions) {
      if (typeof s !== 'string' || !s.trim() || s.trim().length > SESSION_MAX) throw new HttpError(400, tr('sessions precisa ser uma lista de ids de sessão (até {0} caracteres cada)', [SESSION_MAX]));
      if (!sessions.includes(s.trim())) sessions.push(s.trim());
    }
  } else throw new HttpError(400, tr('session é obrigatório (um id estável da sessão)'));
  if (!sessions.length || sessions.length > SESSIONS_MAX) throw new HttpError(400, tr('sessions precisa ter de 1 a {0} sessões', [SESSIONS_MAX]));
  if (r.fetch !== undefined && typeof r.fetch !== 'boolean') throw new HttpError(400, tr('fetch precisa ser true ou false'));
  return { tool, sessions, fetch: r.fetch !== false };
}

/** InvalidRequest do registro de mensagens vira 400 (o fail() genérico só conhece HttpError). */
function asHttpError(err: unknown): unknown {
  return err instanceof InvalidRequest ? new HttpError(400, err.message) : err;
}

/** Trata POST /api/external/inbox (método e trava já conferidos). */
export async function handleExternalInbox(req: IncomingMessage, res: ServerResponse, registry: MessageRegistry | undefined): Promise<void> {
  const ask = parseExternalInbox(await readJson(req));
  if (!registry) {
    sendJson(res, 404, { error: tr('mensagens desligadas') });
    return;
  }
  let messages;
  try {
    messages = registry.externalPoll(ask);
  } catch (err) {
    throw asHttpError(err);
  }
  sendJson(res, 200, { messages });
}

/** Trata POST /api/external/inbox/ack (método e trava já conferidos). */
export async function handleExternalInboxAck(req: IncomingMessage, res: ServerResponse, registry: MessageRegistry | undefined): Promise<void> {
  const raw = await readJson(req);
  const ask = parseExternalInbox(raw);
  if (!registry) {
    sendJson(res, 404, { error: tr('mensagens desligadas') });
    return;
  }
  try {
    registry.externalAck({ tool: ask.tool, session: ask.sessions[0], results: (raw as Rec).results });
  } catch (err) {
    throw asHttpError(err);
  }
  sendJson(res, 200, { ok: true });
}

// ------------------------------------------------------------------ uso da conta (a cota do plano)
//
//   POST /api/external/usage  {tool, windows: [{windowMinutes, usedPercent, resetsAt?}], fetchedAt?}: {ok: true}
//
// O cartão de uso do topo (client/src/ui/usage.ts) mostra janelas do plano: quem manda os eventos também pode mandar
// as que a ferramenta dele expõe, lidas no dispositivo (sem credenciais aqui: o servidor só guarda o que recebeu).

export function parseExternalUsage(raw: unknown): { tool: string; usage: AccountUsage } {
  const r = rec(raw);
  if (!r) throw new HttpError(400, tr('esperado um objeto JSON com tool e windows'));
  const tool = optStr(r, 'tool', 32)?.toLowerCase();
  if (!tool || !TOOL_RE.test(tool)) throw new HttpError(400, tr('tool precisa ser um nome curto com letras minúsculas, números e hífen (ex.: grok)'));
  if (!Array.isArray(r.windows) || r.windows.length === 0 || r.windows.length > WINDOWS_MAX) {
    throw new HttpError(400, tr('usage precisa de windows: de 1 a {0} janelas (windowMinutes, usedPercent, resetsAt)', [WINDOWS_MAX]));
  }
  const windows = r.windows.map((w) => {
    const x = rec(w);
    if (!x) throw new HttpError(400, tr('cada janela precisa ser um objeto com windowMinutes e usedPercent'));
    const windowMinutes = optCount(x, 'windowMinutes');
    const usedPercent = optCount(x, 'usedPercent');
    if (!windowMinutes || windowMinutes > 60 * 24 * 365) throw new HttpError(400, tr('windowMinutes precisa ser um número inteiro de minutos'));
    if (usedPercent === undefined || usedPercent > 100) throw new HttpError(400, tr('usedPercent precisa ser um número de 0 a 100'));
    const resetsAt = optCount(x, 'resetsAt');
    // Rótulo opcional: curto, numa linha (o cartão do topo é estreito).
    const label = optStr(x, 'label', 12);
    if (label && /[\x00-\x1f\x7f]/.test(label)) throw new HttpError(400, tr('label precisa ser um texto curto sem quebra de linha'));
    return { windowMinutes, usedPercent, ...(resetsAt !== undefined ? { resetsAt } : {}), ...(label ? { label } : {}) };
  });
  return { tool, usage: { source: 'external', windows, fetchedAt: optCount(r, 'fetchedAt') ?? Date.now() } };
}

/** Trata POST /api/external/usage (método e trava já conferidos). */
export async function handleExternalUsage(req: IncomingMessage, res: ServerResponse, live: ExternalLive | undefined): Promise<void> {
  const { tool, usage } = parseExternalUsage(await readJson(req));
  if (!live?.applyUsage) {
    sendJson(res, 404, { error: tr('agentes externos desligados (HABBLAUD_EXTERNAL=0)') });
    return;
  }
  try {
    live.applyUsage(tool, usage);
  } catch (err) {
    log.warnOnce(`external-usage:${errMsg(err)}`, tr('Agentes externos: falha ao guardar o uso ({0}).', [errMsg(err)]));
    throw err;
  }
  sendJson(res, 200, { ok: true });
}
