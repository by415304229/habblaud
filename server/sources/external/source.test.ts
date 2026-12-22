// Fonte dos agentes externos: eventos -> conta da ferramenta, personagem, atividades, status e saída.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../../accounts/service';
import { setQuiet } from '../../log';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { createTerminalParser } from '../terminal';
import { externalActivity, ExternalSource, toolDisplayName, type ExternalEvent } from './source';

setQuiet(true);

const CWD = '/projetos/loja';

let stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops) s();
  stops = [];
});

function setup(opts: { ttlMin?: number; transcriptsDir?: string } = {}) {
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const late: { office?: Office } = {};
  const accounts = new AccountsService({ dirs: [], home: '/home/x', env: {}, now, onChange: () => late.office?.markDirty() });
  const office = new Office({
    names: new NameStore(null),
    version: 'teste',
    startedAt: clock,
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: (id) => accounts.find(id)?.detected.name,
    now,
  });
  late.office = office;
  const source = new ExternalSource({ accounts, office, now, sweep: false, ttlMin: opts.ttlMin, transcriptsDir: opts.transcriptsDir });
  stops.push(() => source.stop());
  const ev = (e: Partial<ExternalEvent> & Pick<ExternalEvent, 'event'>) => source.applyEvent({ tool: 'grok', session: 's1', cwd: CWD, ...e });
  return {
    accounts,
    office,
    source,
    ev,
    advance(ms: number) {
      clock += ms;
    },
    agent: (id = 'grok:s1') => office.get(id),
  };
}

describe('ExternalSource', () => {
  it('o primeiro evento cria a conta da ferramenta e o personagem na sala do projeto', () => {
    const w = setup();
    expect(w.ev({ event: 'start', title: 'Refatorar o login', model: 'grok-5' })).toEqual({ ok: true });
    const a = w.agent();
    expect(a).toMatchObject({ provider: 'external', account: 'grok', kind: 'main', status: 'idle', sessionId: 's1', title: 'Refatorar o login', model: 'grok-5' });
    const acc = w.accounts.entriesOf('external');
    expect(acc.map((e) => [e.id, e.detected.name, e.detected.short])).toEqual([['grok', 'Grok', 'G']]);
    expect(w.source.sources()).toEqual([{ label: 'grok', provider: 'external', path: 'external:grok', sessions: 1, ok: true }]);
    expect(w.office.roomPath(a!.roomId)).toBe(CWD);
  });

  it('sem cwd no primeiro evento, recusa (e não cria nada)', () => {
    const w = setup();
    const r = w.source.applyEvent({ tool: 'grok', session: 's1', event: 'prompt', text: 'oi' });
    expect(r.ok).toBe(false);
    expect(w.agent()).toBeUndefined();
    // Depois de conhecida, a sessão dispensa o cwd.
    w.ev({ event: 'start' });
    expect(w.source.applyEvent({ tool: 'grok', session: 's1', event: 'idle' })).toEqual({ ok: true });
  });

  it('prompt e activity deixam trabalhando; waiting levanta a mão; idle volta a ocioso', () => {
    const w = setup();
    w.ev({ event: 'prompt', text: 'Corrija o teste do login' });
    expect(w.agent()?.status).toBe('working');
    expect(w.agent()?.activity).toMatchObject({ kind: 'prompt' });

    w.advance(1_000);
    w.ev({ event: 'activity', kind: 'run', text: 'Rodando os testes', detail: 'npm test' });
    expect(w.agent()?.activity).toMatchObject({ kind: 'run', icon: '💻', text: 'Rodando os testes', detail: 'npm test' });
    expect(w.agent()?.stats.toolCalls).toBe(1);

    w.advance(1_000);
    w.ev({ event: 'waiting', text: 'aprovar um comando' });
    expect(w.agent()).toMatchObject({ status: 'waiting', waitingFor: 'aprovar um comando' });

    w.advance(1_000);
    w.ev({ event: 'waiting' });
    expect(w.agent()?.waitingFor).toBe('responder no Grok');

    w.advance(1_000);
    w.ev({ event: 'idle' });
    expect(w.agent()?.status).toBe('idle');
  });

  it('activity com toolName é descrita como a ferramenta do Claude Code', () => {
    const w = setup();
    w.ev({ event: 'activity', toolName: 'Read', input: { file_path: '/projetos/loja/src/login.ts' } });
    expect(w.agent()?.activity).toMatchObject({ kind: 'read', tool: 'Read' });
    expect(w.agent()?.activity?.text).toContain('login.ts');
  });

  it('activity sem text nem toolName é recusada', () => {
    const w = setup();
    expect(w.ev({ event: 'activity' }).ok).toBe(false);
  });

  it('end tira o personagem; end de sessão desconhecida é aceito sem efeito', () => {
    const w = setup();
    expect(w.ev({ event: 'end', session: 'nunca-vista' })).toEqual({ ok: true });
    w.ev({ event: 'start' });
    w.ev({ event: 'end' });
    expect(w.agent()?.status).toBe('offline');
    expect(w.source.sources()[0].sessions).toBe(0);
  });

  it('sessão esquecida (sem eventos além do prazo) sai sozinha', () => {
    const w = setup({ ttlMin: 5 });
    w.ev({ event: 'start' });
    w.advance(4 * 60_000);
    w.source.sweep();
    expect(w.agent()?.status).toBe('idle');
    w.advance(2 * 60_000);
    w.source.sweep();
    expect(w.agent()?.status).toBe('offline');
  });

  it('uso da conta (cota do plano) mandado pelo dispositivo vai para o cartão do topo, mesmo sem sessão aberta', () => {
    const w = setup();
    const card = () => w.accounts.list(new Map()).find((a) => a.id === 'grok');
    expect(card()?.usage).toBeUndefined();
    w.source.applyUsage('Grok', { source: 'external', fetchedAt: 1_800_000_000_000, windows: [{ windowMinutes: 1440, usedPercent: 12, resetsAt: 1_800_003_600_000 }] });
    expect(card()).toMatchObject({ provider: 'external', sessions: 0, usageStatus: 'ok', usage: { source: 'external', windows: [{ windowMinutes: 1440, usedPercent: 12 }] } });
    // Deu problema ao guardar: propaga (a rota responde 500 e avisa no log).
    const broken = new AccountsService({ dirs: [], home: '/home/x', env: {}, now: () => 1, onChange: () => undefined });
    broken.setUsage = () => {
      throw new Error('disco cheio');
    };
    const s = new ExternalSource({ accounts: broken, office: w.office, now: () => 1, sweep: false });
    expect(() => s.applyUsage('grok', { source: 'external', fetchedAt: 1, windows: [{ windowMinutes: 1440, usedPercent: 1 }] })).toThrow('disco cheio');
  });

  it('ferramentas diferentes viram contas diferentes; o nome exibido pode vir do evento', () => {
    const w = setup();
    w.ev({ event: 'start' });
    w.ev({ event: 'start', tool: 'aider', toolLabel: 'Aider CLI', session: 'x' });
    expect(w.accounts.entriesOf('external').map((e) => [e.id, e.detected.name])).toEqual([
      ['grok', 'Grok'],
      ['aider', 'Aider CLI'],
    ]);
    expect(w.agent('aider:x')?.account).toBe('aider');
  });

  it('segredos no texto são mascarados', () => {
    const w = setup();
    w.ev({ event: 'activity', kind: 'run', text: 'curl', detail: 'curl -H "Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"' });
    expect(w.agent()?.activity?.detail).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });
});

describe('helpers', () => {
  it('toolDisplayName', () => {
    expect(toolDisplayName('grok')).toBe('Grok');
    expect(toolDisplayName('grok', ' Grok Bot ')).toBe('Grok Bot');
  });

  it('externalActivity: kind padrão other', () => {
    expect(externalActivity({ tool: 'grok', session: 's', event: 'activity', text: 'Fazendo algo' }, 'id', 1)).toMatchObject({ kind: 'other', icon: '🛠️' });
  });
});

describe('ExternalSource: tokens', () => {
  it('tokensIn / tokensOut são o total acumulado que quem manda informa; nunca diminuem; ausente = zero', () => {
    const w = setup();
    w.ev({ event: 'start', tokensIn: 100, tokensOut: 5 });
    expect(w.agent()?.stats).toMatchObject({ tokensIn: 100, tokensOut: 5 });
    w.ev({ event: 'activity', tokensIn: 150, tokensOut: 9, kind: 'other', text: 'lendo' });
    expect(w.agent()?.stats).toMatchObject({ tokensIn: 150, tokensOut: 9, toolCalls: 1 });
    // um evento atrasado com um total menor não faz a conta voltar
    w.ev({ event: 'idle', tokensIn: 120 });
    expect(w.agent()?.stats).toMatchObject({ tokensIn: 150, tokensOut: 9 });
    // um evento sem tokens (quem manda não sabe) não zera o que já tinha
    w.ev({ event: 'prompt', text: 'de novo' });
    expect(w.agent()?.stats).toMatchObject({ tokensIn: 150, tokensOut: 9 });
    w.source.applyEvent({ tool: 'grok', session: 's2', cwd: CWD, event: 'start' });
    expect(w.office.get('grok:s2')?.stats).toMatchObject({ tokensIn: 0, tokensOut: 0 });
  });
});

describe('ExternalSource: conversa (transcript)', () => {
  it('as linhas enviadas formam o arquivo que o terminal lê; sair da sessão apaga o arquivo', () => {
    const transcriptsDir = mkdtempSync(join(tmpdir(), 'habblaud-external-'));
    const w = setup({ transcriptsDir });
    w.ev({ event: 'start' });
    const line = JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'oi' } });
    expect(w.source.appendTranscript({ tool: 'grok', session: 's1', lines: [line] })).toEqual({ ok: true });
    const file = w.source.transcriptPathOf('grok:s1')!;
    expect(file.startsWith(transcriptsDir)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(`${line}\n`);
    // O formato é o do transcript do Claude Code: o parser do terminal transforma a linha em uma entrada.
    expect(createTerminalParser().push(line).map((e) => e.kind)).toEqual(['user']);

    w.ev({ event: 'end' });
    expect(w.source.transcriptPathOf('grok:s1')).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    rmSync(transcriptsDir, { recursive: true, force: true });
  });

  it('ids diferentes não batem o mesmo arquivo, mesmo depois de limpos para o nome', () => {
    const transcriptsDir = mkdtempSync(join(tmpdir(), 'habblaud-external-'));
    const w = setup({ transcriptsDir });
    w.ev({ event: 'start' });
    w.source.applyEvent({ tool: 'grok', session: 'a/b', event: 'start', cwd: CWD });
    for (const session of ['s1', 'a/b']) w.source.appendTranscript({ tool: 'grok', session, lines: ['{}'] });
    expect(w.source.transcriptPathOf('grok:s1')).not.toBe(w.source.transcriptPathOf('grok:a/b'));
    rmSync(transcriptsDir, { recursive: true, force: true });
  });

  it('a primeira remessa de uma sessão substitui o que estiver no caminho; as seguintes acrescentam', () => {
    const transcriptsDir = mkdtempSync(join(tmpdir(), 'habblaud-external-'));
    const w = setup({ transcriptsDir });
    w.ev({ event: 'start' });
    w.source.appendTranscript({ tool: 'grok', session: 's1', lines: ['{"velha":1}'] });
    const file = w.source.transcriptPathOf('grok:s1')!;
    w.ev({ event: 'end' });
    writeFileSync(file, '{"sobra":1}\n'); // de outra execução, no mesmo caminho
    w.ev({ event: 'start' });
    w.source.appendTranscript({ tool: 'grok', session: 's1', lines: ['{"nova":1}', '{"nova":2}'] });
    w.source.appendTranscript({ tool: 'grok', session: 's1', lines: ['{"nova":3}'] });
    expect(readFileSync(file, 'utf8')).toBe('{"nova":1}\n{"nova":2}\n{"nova":3}\n');
    rmSync(transcriptsDir, { recursive: true, force: true });
  });

  it('conversas de execuções anteriores são apagadas quando a fonte começa', () => {
    const transcriptsDir = mkdtempSync(join(tmpdir(), 'habblaud-external-'));
    const old = setup({ transcriptsDir });
    old.ev({ event: 'start' });
    old.source.appendTranscript({ tool: 'grok', session: 's1', lines: ['{}'] });
    const file = old.source.transcriptPathOf('grok:s1')!;
    const notes = join(dirname(file), 'notas.txt');
    writeFileSync(notes, 'fica'); // só apaga o que ela mesma cria
    expect(existsSync(file)).toBe(true);
    setup({ transcriptsDir });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(notes)).toBe(true);
    rmSync(transcriptsDir, { recursive: true, force: true });
  });

  it('sessão que nunca entrou, ou fonte sem diretório de conversas, recusa', () => {
    const w = setup();
    w.ev({ event: 'start' });
    expect(w.source.appendTranscript({ tool: 'grok', session: 's1', lines: ['{}'] })).toEqual({ ok: false, error: expect.any(String) });
    const dir = mkdtempSync(join(tmpdir(), 'habblaud-external-'));
    const comDir = setup({ transcriptsDir: dir });
    expect(comDir.source.appendTranscript({ tool: 'grok', session: 'nunca', lines: ['{}'] })).toEqual({ ok: false, error: expect.any(String) });
    rmSync(dir, { recursive: true, force: true });
  });
});
