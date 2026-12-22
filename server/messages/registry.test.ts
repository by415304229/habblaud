// Registro das mensagens pelo escritório: presença das sessões (canMessage no snapshot), validação, limites, entrega
// ao plugin, confirmação, prazos, agente que sai, limpeza das resolvidas e a entrega fictícia do demo.
// Tudo com dados sintéticos e relógio injetado.
import { describe, expect, it } from 'vitest';
import type { AgentInfo } from '../../shared/types';
import { setQuiet } from '../log';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { AttachmentStore, type Attachment } from '../spawn/attachments';
import {
  COMMAND_DESCRIPTION_MAX,
  COMMANDS_MAX,
  ERR_GONE,
  ERR_EXTERNAL_NOT_CONFIRMED,
  ERR_EXTERNAL_NOT_FETCHED,
  ERR_EXTERNAL_UNAVAILABLE,
  ERR_NOT_CONFIRMED,
  ERR_NOT_FETCHED,
  ERR_REFUSED,
  ERR_SESSION_CHANGED,
  EXTERNAL_QUEUED_TIMEOUT_MS,
  EXTERNAL_SENT_TIMEOUT_MS,
  INBOX_BATCH,
  KEEP_MS,
  MAX_OPEN,
  MessageRegistry,
  parseCommands,
  PRESENCE_MS,
  QUEUED_TIMEOUT_MS,
  SENT_TIMEOUT_MS,
  type SendResult,
} from './registry';

setQuiet(true);

const MAIN = 'acc:1';
const SESSION = 'sess-1';
const OTHER = 'acc:2';
const SUB = `${SESSION}:a1b2c3`;
/** Agente externo (como local/reporter.mjs reporta um ZCode): conta = o slug da ferramenta. */
const EXT = 'zcode:s1';

function setup() {
  let now = 1_000_000;
  const clock = { now: () => now, advance: (ms: number) => (now += ms) };
  let registry: MessageRegistry | undefined;
  const office = new Office({
    names: new NameStore(null),
    version: 't',
    startedAt: 0,
    accounts: () => [],
    sources: () => [],
    accountName: () => undefined,
    messages: () => registry?.reachable() ?? new Set(),
    now: clock.now,
  });
  office.addMain({ id: MAIN, account: 'acc', sessionId: SESSION, cwd: '/p/loja', role: 'Agente principal', startedAt: 0, status: 'idle' });
  office.addMain({ id: OTHER, account: 'acc', sessionId: 'sess-2', cwd: '/p/api', role: 'Agente principal', startedAt: 0, status: 'idle' });
  office.addMain({ id: EXT, provider: 'external', account: 'zcode', sessionId: 'z1', cwd: '/p/zcode', role: 'ZCode', startedAt: 0, status: 'working' });
  registry = new MessageRegistry({
    office,
    demoAgent: (id) => office.demoAgent(id),
    demoDeliver: (id, text) => office.deliverDemoMessage(id, text),
    now: clock.now,
  });
  return { office, registry, clock };
}

const snapAgent = (office: Office, id: string): AgentInfo | undefined => office.commit().snapshot.agents.find((a) => a.id === id);

function sent(r: SendResult): string {
  if (!('message' in r)) throw new Error(`recusada: ${JSON.stringify(r)}`);
  return r.message.id;
}

describe('MessageRegistry: presença', () => {
  it('a sessão que pergunta pela caixa de entrada passa a receber mensagens (canMessage) e o snapshot muda só na transição', () => {
    const { office, registry, clock } = setup();
    expect(snapAgent(office, MAIN)?.canMessage).toBeUndefined();
    expect(office.commit().changed).toBe(false);

    expect(registry.inbox({ session: SESSION, account: 'acc' })).toEqual([]);
    expect(registry.canMessage(MAIN)).toBe(true);
    expect(registry.reachable()).toEqual(new Set([MAIN]));
    const c1 = office.commit();
    expect(c1.changed).toBe(true);
    expect(c1.snapshot.agents.find((a) => a.id === MAIN)?.canMessage).toBe(true);
    expect(c1.snapshot.agents.find((a) => a.id === OTHER)?.canMessage).toBeUndefined();
    expect(c1.snapshot.meta.messages).toBe(true);

    // A rodada seguinte (2 s depois) não mexe no snapshot.
    clock.advance(2_000);
    registry.inbox({ session: SESSION });
    registry.tick();
    expect(office.commit().changed).toBe(false);

    // Sem rodada por PRESENCE_MS: volta a não receber.
    clock.advance(PRESENCE_MS);
    expect(registry.canMessage(MAIN)).toBe(false);
    registry.tick();
    const c2 = office.commit();
    expect(c2.changed).toBe(true);
    expect(c2.snapshot.agents.find((a) => a.id === MAIN)?.canMessage).toBeUndefined();
  });

  it('sessão desconhecida, de outra conta, de quem saiu ou corpo inválido: nenhuma presença', () => {
    const { office, registry } = setup();
    expect(registry.inbox({ session: 'nao-existe' })).toEqual([]);
    expect(registry.inbox({ session: SESSION, account: 'outra-conta' })).toEqual([]);
    expect(registry.canMessage(MAIN)).toBe(false);
    office.closeMain(OTHER);
    expect(registry.inbox({ session: 'sess-2' })).toEqual([]);
    expect(registry.canMessage(OTHER)).toBe(false);
    for (const bad of [null, {}, { session: '' }, { session: 42 }, []]) expect(() => registry.inbox(bad)).toThrow(/session/);
  });

  it('subagente nunca recebe (mesma sessão do principal: a presença vai para o principal)', () => {
    const { office, registry } = setup();
    office.addSub({ id: SUB, parentId: MAIN, sessionId: SESSION, role: 'Explore', background: false, startedAt: 0 });
    registry.inbox({ session: SESSION });
    const snap = office.commit().snapshot;
    expect(snap.agents.find((a) => a.id === MAIN)?.canMessage).toBe(true);
    expect(snap.agents.find((a) => a.id === SUB)?.canMessage).toBeUndefined();
    expect(registry.send({ agentId: SUB, text: 'oi' })).toEqual({ error: 'unavailable', reason: expect.stringMatching(/subagentes/) });
  });
});

describe('MessageRegistry: mandar', () => {
  it('valida o corpo: agentId e texto, vazio e acima de 20.000 caracteres', () => {
    const { registry } = setup();
    registry.inbox({ session: SESSION });
    for (const bad of [null, {}, { agentId: MAIN }, { text: 'oi' }, { agentId: MAIN, text: 3 }]) expect(() => registry.send(bad)).toThrow(/agentId/);
    expect(() => registry.send({ agentId: MAIN, text: '  \n ' })).toThrow(/vazia/);
    expect(() => registry.send({ agentId: MAIN, text: 'x'.repeat(20_001) })).toThrow(/20\.000/);
    expect('message' in registry.send({ agentId: MAIN, text: 'x'.repeat(20_000) })).toBe(true);
  });

  it('agente desconhecido (not-found), sem o plugin conectado ou que saiu (unavailable, com o motivo)', () => {
    const { office, registry } = setup();
    expect(registry.send({ agentId: 'nao-existe', text: 'oi' })).toEqual({ error: 'not-found' });
    expect(registry.send({ agentId: MAIN, text: 'oi' })).toEqual({ error: 'unavailable', reason: expect.stringMatching(/habblaud-mensagens/) });
    registry.inbox({ session: SESSION });
    office.closeMain(MAIN);
    expect(registry.send({ agentId: MAIN, text: 'oi' })).toEqual({ error: 'unavailable', reason: expect.stringMatching(/saiu/) });
  });

  it(`no máximo ${MAX_OPEN} mensagens não resolvidas por agente (too-many); resolvidas não contam`, () => {
    const { registry } = setup();
    registry.inbox({ session: SESSION });
    registry.inbox({ session: 'sess-2' });
    const ids = Array.from({ length: MAX_OPEN }, (_, i) => sent(registry.send({ agentId: MAIN, text: `m${i}` })));
    expect(registry.send({ agentId: MAIN, text: 'demais' })).toEqual({ error: 'too-many' });
    // Outro agente tem a própria fila.
    expect('message' in registry.send({ agentId: OTHER, text: 'oi' })).toBe(true);
    const batch = registry.inbox({ session: SESSION });
    registry.ack({ session: SESSION, results: [{ id: batch[0].id, ok: true }] });
    expect(registry.get(ids[0])?.status).toBe('delivered');
    expect('message' in registry.send({ agentId: MAIN, text: 'agora cabe' })).toBe(true);
  });

  it('a resposta (201/GET) é só a situação: o texto nunca sai para a página', () => {
    const { registry, clock } = setup();
    registry.inbox({ session: SESSION });
    const r = registry.send({ agentId: MAIN, text: 'segredo do usuário' });
    expect(r).toEqual({ message: { id: expect.stringMatching(/^m-/), agentId: MAIN, status: 'queued', createdAt: clock.now(), updatedAt: clock.now() } });
    const id = sent(r);
    expect(JSON.stringify(registry.get(id))).not.toContain('segredo');
  });
});

describe('MessageRegistry: comandos de barra', () => {
  it('comando de painel não entra na fila (unavailable, com o motivo); os de texto e os com argumento passam', () => {
    const { registry } = setup();
    registry.inbox({ session: SESSION });
    expect(registry.send({ agentId: MAIN, text: '/usage' })).toEqual({ error: 'unavailable', reason: expect.stringMatching(/\/usage abre um painel/) });
    expect(registry.send({ agentId: MAIN, text: '/Config' })).toEqual({ error: 'unavailable', reason: expect.stringMatching(/\/config abre um painel/) });
    expect(registry.send({ agentId: MAIN, text: '/model' })).toEqual({ error: 'unavailable', reason: expect.stringMatching(/\/model sem argumento/) });
    expect(registry.size).toBe(0);
    expect('message' in registry.send({ agentId: MAIN, text: '/model opus' })).toBe(true);
    expect('message' in registry.send({ agentId: MAIN, text: '/compact' })).toBe(true);
    expect('message' in registry.send({ agentId: MAIN, text: 'como eu abro o /usage?' })).toBe(true);
  });
});

describe('MessageRegistry: entrega pelo plugin', () => {
  it('a rodada entrega as mensagens do próprio agente na ordem (até 5) com o texto como foi digitado e marca sent', () => {
    const { registry, clock } = setup();
    registry.inbox({ session: SESSION });
    registry.inbox({ session: 'sess-2' });
    const text = '  Use a chave sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 no .env\n\ne rode `npm test`  ';
    const first = sent(registry.send({ agentId: MAIN, text }));
    const others = [1, 2, 3, 4].map((i) => sent(registry.send({ agentId: MAIN, text: `m${i}` })));
    sent(registry.send({ agentId: OTHER, text: 'para o outro' }));
    clock.advance(500);

    const batch = registry.inbox({ session: SESSION });
    expect(batch.length).toBe(INBOX_BATCH);
    expect(batch[0]).toEqual({ id: first, text });
    expect(batch.slice(1).map((m) => m.id)).toEqual(others);
    expect(registry.get(first)).toMatchObject({ status: 'sent', updatedAt: clock.now() });
    // Já buscadas não voltam; as do outro agente só saem para a sessão dele.
    expect(registry.inbox({ session: SESSION })).toEqual([]);
    expect(registry.inbox({ session: 'sess-2' }).map((m) => m.text)).toEqual(['para o outro']);
  });

  it('confirmação: ok → delivered com a atividade (mascarada e cortada) no feed; falha → failed com o motivo', () => {
    const { office, registry, clock } = setup();
    registry.inbox({ session: SESSION });
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
    const a = sent(registry.send({ agentId: MAIN, text: `Use ${secret} ${'e mais um pouco '.repeat(40)}` }));
    const b = sent(registry.send({ agentId: MAIN, text: 'outra' }));
    const c = sent(registry.send({ agentId: MAIN, text: 'terceira' }));
    registry.inbox({ session: SESSION });
    office.commit();
    clock.advance(1_000);
    registry.ack({ session: SESSION, results: [{ id: a, ok: true }, { id: b, ok: false, error: 'a sessão recusou (drop)' }, { id: c, ok: false }] });
    expect(registry.get(a)).toEqual({ id: a, agentId: MAIN, status: 'delivered', createdAt: clock.now() - 1_000, updatedAt: clock.now() });
    expect(registry.get(b)).toMatchObject({ status: 'failed', error: 'a sessão recusou (drop)' });
    expect(registry.get(c)).toMatchObject({ status: 'failed', error: ERR_REFUSED });

    const commit = office.commit();
    const feed = commit.feed.map((f) => f.activity);
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ kind: 'communicate', icon: '✉️', text: 'Mensagem pelo Habblaud', at: clock.now() });
    expect(feed[0].detail).not.toContain(secret);
    expect(feed[0].detail!.length).toBeLessThanOrEqual(300);
    expect(feed[0].detail).toMatch(/^Use /);
  });

  it('confirmação de outra sessão, de id desconhecido ou de mensagem não buscada é ignorada; corpo inválido lança', () => {
    const { registry } = setup();
    registry.inbox({ session: SESSION });
    const queued = sent(registry.send({ agentId: MAIN, text: 'na fila' }));
    registry.ack({ session: SESSION, results: [{ id: queued, ok: true }, { id: 'nao-existe', ok: true }, { foo: 1 }, null] });
    expect(registry.get(queued)?.status).toBe('queued');
    const [m] = registry.inbox({ session: SESSION });
    registry.ack({ session: 'sess-2', results: [{ id: m.id, ok: true }] });
    expect(registry.get(m.id)?.status).toBe('sent');
    for (const bad of [null, {}, { session: SESSION }, { session: SESSION, results: 'x' }]) expect(() => registry.ack(bad)).toThrow(/results/);
  });
});

describe('MessageRegistry: prazos e limpeza', () => {
  it('na fila sem ser buscada: falha em 60 s; buscada sem confirmação: falha em 30 s', () => {
    const { registry, clock } = setup();
    registry.inbox({ session: SESSION });
    const a = sent(registry.send({ agentId: MAIN, text: 'a' }));
    clock.advance(QUEUED_TIMEOUT_MS - 1);
    // A sessão continua presente (pergunta pela caixa), mas sem buscar esta: só o prazo conta.
    registry.inbox({ session: 'sess-2' });
    registry.tick();
    expect(registry.get(a)?.status).toBe('queued');
    clock.advance(1);
    registry.tick();
    expect(registry.get(a)).toMatchObject({ status: 'failed', error: ERR_NOT_FETCHED });

    registry.inbox({ session: SESSION });
    const b = sent(registry.send({ agentId: MAIN, text: 'b' }));
    registry.inbox({ session: SESSION });
    clock.advance(SENT_TIMEOUT_MS - 1);
    registry.tick();
    expect(registry.get(b)?.status).toBe('sent');
    clock.advance(1);
    registry.tick();
    expect(registry.get(b)).toMatchObject({ status: 'failed', error: ERR_NOT_CONFIRMED });
  });

  it('confirmação atrasada (depois do prazo) ainda corrige a situação: o plugin é quem sabe se entrou', () => {
    const { office, registry, clock } = setup();
    registry.inbox({ session: SESSION });
    const id = sent(registry.send({ agentId: MAIN, text: 'entrou tarde' }));
    registry.inbox({ session: SESSION });
    clock.advance(SENT_TIMEOUT_MS);
    registry.tick();
    expect(registry.get(id)?.status).toBe('failed');
    office.commit();
    registry.ack({ session: SESSION, results: [{ id, ok: true }] });
    expect(registry.get(id)).toMatchObject({ status: 'delivered' });
    expect(registry.get(id)?.error).toBeUndefined();
    expect(office.commit().feed.map((f) => f.activity.detail)).toEqual(['entrou tarde']);
    // Resolvida de vez: outra confirmação não muda nada.
    registry.ack({ session: SESSION, results: [{ id, ok: false, error: 'x' }] });
    expect(registry.get(id)?.status).toBe('delivered');
  });

  it('agente que sai: as mensagens não resolvidas falham e a presença some', () => {
    const { office, registry } = setup();
    registry.inbox({ session: SESSION });
    const a = sent(registry.send({ agentId: MAIN, text: 'a' }));
    const b = sent(registry.send({ agentId: MAIN, text: 'b' }));
    registry.inbox({ session: SESSION });
    const c = sent(registry.send({ agentId: MAIN, text: 'c' }));
    office.closeMain(MAIN);
    registry.tick();
    for (const id of [a, b, c]) expect(registry.get(id)).toMatchObject({ status: 'failed', error: ERR_GONE });
    expect(registry.reachable().size).toBe(0);
  });

  it('/clear ou /resume antes da busca: a mensagem não vai para a sessão nova e falha', () => {
    const { office, registry } = setup();
    registry.inbox({ session: SESSION });
    const id = sent(registry.send({ agentId: MAIN, text: 'para a conversa antiga' }));
    office.switchSession(MAIN, 'sess-nova');
    expect(registry.inbox({ session: 'sess-nova' })).toEqual([]);
    registry.tick();
    expect(registry.get(id)).toMatchObject({ status: 'failed', error: ERR_SESSION_CHANGED });
    // A mandada depois da troca vai para a sessão nova.
    const next = sent(registry.send({ agentId: MAIN, text: 'para a nova' }));
    expect(registry.inbox({ session: 'sess-nova' }).map((m) => m.id)).toEqual([next]);
  });

  it('resolvidas ficam 10 min para a consulta e depois somem', () => {
    const { registry, clock } = setup();
    registry.inbox({ session: SESSION });
    const id = sent(registry.send({ agentId: MAIN, text: 'a' }));
    registry.ack({ session: SESSION, results: [{ id: registry.inbox({ session: SESSION })[0].id, ok: true }] });
    clock.advance(KEEP_MS - 1);
    registry.tick();
    expect(registry.get(id)?.status).toBe('delivered');
    clock.advance(1);
    registry.tick();
    expect(registry.get(id)).toBeUndefined();
    expect(registry.size).toBe(0);
  });
});

describe('MessageRegistry: agentes externos (ZCode, dsh…: entrega pelo dispositivo)', () => {
  const poll = (fetch = true) => ({ tool: 'zcode', sessions: ['z1'], fetch });

  it('o dispositivo marca presença (fetch: false) e a mensagem só é aceita com ele em contato', () => {
    const { office, registry, clock } = setup();
    expect(registry.send({ agentId: EXT, text: 'oi' })).toEqual({ error: 'unavailable', reason: ERR_EXTERNAL_UNAVAILABLE });
    expect(snapAgent(office, EXT)?.canMessage).toBeUndefined();

    expect(registry.externalPoll(poll(false))).toEqual([]);
    expect(registry.canMessage(EXT)).toBe(true);
    expect(registry.reachable()).toEqual(new Set([EXT]));
    expect(snapAgent(office, EXT)?.canMessage).toBe(true);
    expect(snapAgent(office, MAIN)?.canMessage).toBeUndefined();

    // Outra ferramenta ou outra sessão: nenhuma presença. (Uma rodada cobre todas as sessões que o dispositivo vê.)
    registry.tick();
    clock.advance(PRESENCE_MS);
    expect(registry.externalPoll({ tool: 'dsh', sessions: ['z1'], fetch: false })).toEqual([]);
    expect(registry.externalPoll({ tool: 'zcode', sessions: ['outra', 'z1', 'outra'], fetch: false })).toEqual([]);
    expect(registry.canMessage(EXT)).toBe(true);
    clock.advance(PRESENCE_MS);
    expect(registry.externalPoll({ tool: 'zcode', sessions: ['outra'], fetch: false })).toEqual([]);
    expect(registry.canMessage(EXT)).toBe(false);
    for (const bad of [null, {}, { tool: 'zcode' }, { tool: 'zcode', sessions: [] }, { tool: 'zcode', sessions: 'z1' }, { tool: 'zcode', sessions: [42] }, poll('sim')]) {
      expect(() => registry.externalPoll(bad as never)).toThrow();
    }
  });

  it('uma rodada de várias sessões devolve a próxima mensagem de cada uma, dizendo de qual ela é', () => {
    const { office, registry } = setup();
    office.addMain({ id: 'zcode:z2', provider: 'external', account: 'zcode', sessionId: 'z2', cwd: '/p/zcode', role: 'ZCode', startedAt: 0, status: 'idle' });
    registry.externalPoll({ tool: 'zcode', sessions: ['z1', 'z2', 'nao-esta'], fetch: false });
    const a = sent(registry.send({ agentId: EXT, text: 'para a primeira' }));
    const b = sent(registry.send({ agentId: 'zcode:z2', text: 'para a segunda' }));
    expect(registry.externalPoll({ tool: 'zcode', sessions: ['z1', 'z2', 'nao-esta'], fetch: true })).toEqual([
      { id: a, session: 'z1', text: 'para a primeira' },
      { id: b, session: 'z2', text: 'para a segunda' },
    ]);
    expect(registry.externalPoll({ tool: 'zcode', sessions: ['z1', 'z2'] })).toEqual([]);
  });

  it('sem fetch: a mensagem fica na fila; com fetch: sai uma por vez (a próxima só depois da confirmação) e a confirmação entrega ou falha', () => {
    const { office, registry, clock } = setup();
    registry.externalPoll(poll(false));
    const a = sent(registry.send({ agentId: EXT, text: 'rode os testes' }));
    const b = sent(registry.send({ agentId: EXT, text: 'e depois o commit' }));
    expect(registry.externalPoll(poll(false))).toEqual([]);
    expect(registry.get(a)?.status).toBe('queued');

    expect(registry.externalPoll(poll())).toEqual([{ id: a, session: 'z1', text: 'rode os testes' }]);
    expect(registry.get(a)?.status).toBe('sent');
    expect(registry.externalPoll(poll())).toEqual([]);
    expect(registry.get(b)?.status).toBe('queued');
    // A confirmação de outra sessão (ou pelo caminho do plugin) não vale.
    registry.externalAck({ tool: 'zcode', session: 'outra', results: [{ id: a, ok: true }] });
    registry.ack({ session: 'z1', results: [{ id: a, ok: true }] });
    expect(registry.get(a)?.status).toBe('sent');
    for (const bad of [null, {}, { tool: 'zcode', session: 'z1' }]) expect(() => registry.externalAck(bad)).toThrow();

    registry.externalAck({ tool: 'zcode', session: 'z1', results: [{ id: a, ok: true }] });
    expect(registry.get(a)?.status).toBe('delivered');
    expect(registry.externalPoll(poll())).toEqual([{ id: b, session: 'z1', text: 'e depois o commit' }]);
    registry.externalAck({ tool: 'zcode', session: 'z1', results: [{ id: b, ok: false, error: 'a sessão fechou' }] });
    expect(registry.get(b)).toMatchObject({ status: 'failed', error: 'a sessão fechou' });
    expect(office.commit().feed.map((f) => f.activity.detail)).toEqual(['rode os testes']);
  });

  it('prazos maiores: na fila até 6 h, buscada sem confirmação até 10 min; confirmação atrasada ainda entrega', () => {
    const { registry, clock } = setup();
    registry.externalPoll(poll(false));
    const a = sent(registry.send({ agentId: EXT, text: 'a' }));
    registry.externalPoll(poll(false));
    clock.advance(QUEUED_TIMEOUT_MS * 10);
    registry.externalPoll(poll(false));
    registry.tick();
    expect(registry.get(a)?.status).toBe('queued');
    clock.advance(EXTERNAL_QUEUED_TIMEOUT_MS - QUEUED_TIMEOUT_MS * 10);
    registry.externalPoll(poll(false));
    registry.tick();
    expect(registry.get(a)).toMatchObject({ status: 'failed', error: ERR_EXTERNAL_NOT_FETCHED });

    const b = sent(registry.send({ agentId: EXT, text: 'b' }));
    registry.externalPoll(poll());
    clock.advance(SENT_TIMEOUT_MS * 10);
    registry.externalPoll(poll(false));
    registry.tick();
    expect(registry.get(b)?.status).toBe('sent');
    clock.advance(EXTERNAL_SENT_TIMEOUT_MS - SENT_TIMEOUT_MS * 10);
    registry.externalPoll(poll(false));
    registry.tick();
    expect(registry.get(b)).toMatchObject({ status: 'failed', error: ERR_EXTERNAL_NOT_CONFIRMED });
    registry.externalAck({ tool: 'zcode', session: 'z1', results: [{ id: b, ok: true }] });
    expect(registry.get(b)?.status).toBe('delivered');
  });

  it('o agente que sai: as mensagens falham; comando de barra passa como texto; anexo é recusado', () => {
    const { office, registry } = setup();
    registry.externalPoll(poll(false));
    expect(registry.send({ agentId: EXT, text: '/compact' })).toMatchObject({ message: { status: 'queued' } });
    expect(registry.send({ agentId: EXT, text: 'olha isso', attachments: ['f-1'] })).toEqual({ error: 'unavailable', reason: expect.stringMatching(/anexos/) });
    office.closeMain(EXT);
    registry.tick();
    expect(registry.send({ agentId: EXT, text: 'oi' })).toMatchObject({ error: 'unavailable', reason: expect.stringMatching(/saiu/) });
  });
});

describe('MessageRegistry: comandos de barra da sessão', () => {
  const LIST = [
    { name: 'compact', description: 'Compacta a conversa', source: 'builtin' },
    { name: 'revisar', description: 'Revisa o diff', source: 'user' },
  ];

  it('guarda a lista que a sessão manda e a devolve pelo agente; sem lista, pede (lacksCommands)', () => {
    const { registry } = setup();
    const round = { session: SESSION, account: 'acc' };
    expect(registry.commandsOf(MAIN)).toEqual([]);
    registry.inbox(round);
    expect(registry.lacksCommands(round)).toBe(true);
    registry.inbox({ ...round, commands: LIST });
    expect(registry.lacksCommands(round)).toBe(false);
    expect(registry.commandsOf(MAIN)).toEqual(LIST);
    expect(registry.commandsOf(OTHER)).toEqual([]);
    // Uma lista nova substitui a anterior (um plugin saiu, um servidor MCP entrou).
    registry.inbox({ ...round, commands: [LIST[0]] });
    expect(registry.commandsOf(MAIN)).toEqual([LIST[0]]);
    // Sessão desconhecida ou corpo sem sessão: nada a pedir.
    expect(registry.lacksCommands({ session: 'nao-existe' })).toBe(false);
    expect(registry.lacksCommands({})).toBe(false);
  });

  it('a lista some com a presença da sessão e não vale para outra conversa do mesmo agente', () => {
    const { registry, office, clock } = setup();
    const round = { session: SESSION, account: 'acc' };
    registry.inbox({ ...round, commands: LIST });
    // /clear: o agente é o mesmo, a conversa é outra, e a lista é da anterior.
    office.switchSession(MAIN, 'sess-nova');
    expect(registry.commandsOf(MAIN)).toEqual([]);
    expect(registry.lacksCommands({ session: 'sess-nova', account: 'acc' })).toBe(true);
    registry.inbox({ session: 'sess-nova', account: 'acc', commands: LIST });
    expect(registry.commandsOf(MAIN)).toEqual(LIST);
    clock.advance(PRESENCE_MS);
    registry.tick();
    expect(registry.commandsOf(MAIN)).toEqual([]);
  });

  it('parseCommands: tira o que está fora do formato, repetidos e a barra; descrição numa linha, mascarada e cortada', () => {
    const token = `sk-ant-api03-${'a'.repeat(40)}`;
    const parsed = parseCommands([
      { name: '/model', description: 'Troca o modelo\nda sessão', source: 'builtin' },
      { name: 'model', description: 'repetido', source: 'builtin' },
      { name: 'plugin:cmd', source: 'esquisita' },
      { name: 'com espaço', description: 'x', source: 'user' },
      { name: '', description: 'x', source: 'user' },
      { name: 'x'.repeat(101), description: 'x', source: 'user' },
      { name: 'chave', description: `usa ${token}`, source: 'mcp' },
      { name: 'longo', description: 'd'.repeat(COMMAND_DESCRIPTION_MAX * 2), source: 'user' },
      'texto',
      null,
    ]);
    expect(parsed.map((c) => c.name)).toEqual(['model', 'plugin:cmd', 'chave', 'longo']);
    expect(parsed[0]).toEqual({ name: 'model', description: 'Troca o modelo da sessão', source: 'builtin' });
    expect(parsed[1]).toEqual({ name: 'plugin:cmd', description: '', source: 'builtin' });
    expect(parsed[2].description).not.toContain(token);
    expect(parsed[3].description.length).toBeLessThanOrEqual(COMMAND_DESCRIPTION_MAX);
    expect(parseCommands('nada')).toEqual([]);
    expect(parseCommands(Array.from({ length: COMMANDS_MAX + 10 }, (_, i) => ({ name: `c${i}` })))).toHaveLength(COMMANDS_MAX);
  });
});

describe('MessageRegistry: comando de painel e a origem dele na sessão', () => {
  it('com a lista da sessão, um comando de plugin com nome de painel passa; o nativo continua barrado', () => {
    const { registry } = setup();
    const round = { session: SESSION, account: 'acc' };
    registry.inbox(round);
    // Sem a lista: vale o nome.
    expect(registry.send({ agentId: MAIN, text: '/status' })).toMatchObject({ error: 'unavailable' });
    registry.inbox({ ...round, commands: [{ name: 'status', description: 'Situação do deploy', source: 'plugin' }, { name: 'usage', description: 'Uso do plano', source: 'builtin' }] });
    sent(registry.send({ agentId: MAIN, text: '/status' }));
    expect(registry.send({ agentId: MAIN, text: '/usage' })).toMatchObject({ error: 'unavailable', reason: expect.stringMatching(/painel/) });
  });
});

describe('MessageRegistry: anexos', () => {
  const PNG: Attachment = { name: 'tela.png', type: 'image/png', data: Buffer.from('png') };

  /** Registro com anexos: `write` fica pendente até `settle` ser chamado. */
  function withAttachments() {
    const base = setup();
    const store = new AttachmentStore();
    const writes: Array<{ id: string; names: string[] }> = [];
    let settle: (r: string[] | { error: string }) => void = () => {};
    const registry = new MessageRegistry({
      office: base.office,
      now: base.clock.now,
      attachments: {
        store,
        write: (id, files) => {
          writes.push({ id, names: files.map((f) => f.name) });
          return new Promise((ok) => (settle = ok));
        },
      },
    });
    const put = () => (store.put(PNG) as { id: string }).id;
    return { ...base, registry, store, writes, put, settle: (r: string[] | { error: string }) => settle(r) };
  }
  const flush = () => new Promise((ok) => setTimeout(ok, 0));

  it('a mensagem espera a gravação e sai para a sessão com os caminhos no fim do texto', async () => {
    const t = withAttachments();
    t.registry.inbox({ session: SESSION });
    const id = sent(t.registry.send({ agentId: MAIN, text: 'olha esta tela', attachments: [t.put()] }));
    expect(t.writes).toEqual([{ id, names: ['tela.png'] }]);
    // Gravando: continua na fila e a sessão ainda não a recebe.
    expect(t.registry.get(id)).toMatchObject({ status: 'queued' });
    expect(t.registry.inbox({ session: SESSION })).toEqual([]);
    t.settle(['/home/u/.habblaud/attachments/20261013-120000-m-abc/tela.png']);
    await flush();
    expect(t.registry.inbox({ session: SESSION })).toEqual([{ id, text: 'olha esta tela\n\nAnexo enviado pelo Habblaud:\n- /home/u/.habblaud/attachments/20261013-120000-m-abc/tela.png' }]);
  });

  it('só anexos, sem texto: vale; sem anexos, o texto vazio continua recusado', async () => {
    const t = withAttachments();
    t.registry.inbox({ session: SESSION });
    const id = sent(t.registry.send({ agentId: MAIN, text: '', attachments: [t.put(), t.put()] }));
    t.settle(['/a/tela.png', '/a/tela-2.png']);
    await flush();
    expect(t.registry.inbox({ session: SESSION })).toEqual([{ id, text: 'Anexos enviados pelo Habblaud:\n- /a/tela.png\n- /a/tela-2.png' }]);
    expect(() => t.registry.send({ agentId: MAIN, text: '' })).toThrow();
    expect(() => t.registry.send({ agentId: MAIN, text: 'x', attachments: 'a' })).toThrow();
    expect(() => t.registry.send({ agentId: MAIN, text: 'x', attachments: ['1', '2', '3', '4', '5', '6'] })).toThrow();
  });

  it('não deu para gravar: a mensagem falha com o motivo e não sai', async () => {
    const t = withAttachments();
    t.registry.inbox({ session: SESSION });
    const id = sent(t.registry.send({ agentId: MAIN, text: 'oi', attachments: [t.put()] }));
    t.settle({ error: 'o auxiliar do computador (npm run codex:bridge) não está rodando' });
    await flush();
    expect(t.registry.get(id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/gravar os anexos.*codex:bridge/) });
    expect(t.registry.inbox({ session: SESSION })).toEqual([]);
  });

  it('anexo desconhecido ou já usado: recusada com o motivo, e a mensagem recusada antes não gasta o anexo', () => {
    const t = withAttachments();
    const a = t.put();
    // Sem o plugin conectado a mensagem é recusada: o anexo continua no depósito para a próxima tentativa.
    expect(t.registry.send({ agentId: MAIN, text: 'oi', attachments: [a] })).toMatchObject({ error: 'unavailable' });
    t.registry.inbox({ session: SESSION });
    sent(t.registry.send({ agentId: MAIN, text: 'oi', attachments: [a] }));
    expect(t.registry.send({ agentId: MAIN, text: 'de novo', attachments: [a] })).toMatchObject({ error: 'unavailable', reason: expect.stringMatching(/expirou/) });
    // Registro sem anexos ligados.
    const plain = setup();
    plain.registry.inbox({ session: SESSION });
    expect(plain.registry.send({ agentId: MAIN, text: 'oi', attachments: ['x'] })).toEqual({ error: 'unavailable', reason: 'anexos desligados' });
  });

  it('o agente sai enquanto os anexos são gravados: a mensagem falha e o texto não volta', async () => {
    const t = withAttachments();
    t.registry.inbox({ session: SESSION });
    const id = sent(t.registry.send({ agentId: MAIN, text: 'oi', attachments: [t.put()] }));
    t.office.closeMain(MAIN);
    t.registry.tick();
    expect(t.registry.get(id)).toMatchObject({ status: 'failed', error: ERR_GONE });
    t.settle(['/a/tela.png']);
    await flush();
    expect(t.registry.get(id)).toMatchObject({ status: 'failed', error: ERR_GONE });
  });
});

describe('MessageRegistry: demo', () => {
  it('agente do demo: entrega fictícia em ~1 s com a atividade no agente; nunca sai pela caixa de entrada', () => {
    const { office, registry, clock } = setup();
    office.setDemo(true);
    const demo = office.commit().snapshot.agents.find((a) => a.id.startsWith('demo:') && a.kind === 'main' && a.status !== 'offline')!;
    expect(demo.canMessage).toBe(true);
    const id = sent(registry.send({ agentId: demo.id, text: 'oi, demo' }));
    // Nem a sessão fictícia nem uma real recebem a mensagem do demo.
    expect(registry.inbox({ session: demo.sessionId })).toEqual([]);
    expect(registry.inbox({ session: SESSION })).toEqual([]);
    clock.advance(999);
    registry.tick();
    expect(registry.get(id)?.status).toBe('queued');
    clock.advance(1);
    registry.tick();
    expect(registry.get(id)?.status).toBe('delivered');
    const after = office.commit().snapshot.agents.find((a) => a.id === demo.id)!;
    expect(after.recent.at(-1)).toMatchObject({ kind: 'communicate', text: 'Mensagem pelo Habblaud', detail: 'oi, demo' });
  });

  it('demo desligado no meio do caminho: a mensagem falha (o agente saiu)', () => {
    const { office, registry } = setup();
    office.setDemo(true);
    const demo = office.commit().snapshot.agents.find((a) => a.id.startsWith('demo:') && a.kind === 'main' && a.status !== 'offline')!;
    const id = sent(registry.send({ agentId: demo.id, text: 'oi' }));
    office.setDemo(false);
    registry.tick();
    expect(registry.get(id)).toMatchObject({ status: 'failed', error: ERR_GONE });
  });
});
