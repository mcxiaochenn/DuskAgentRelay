import { useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../api';
import type { Agent, BootstrapData, Trigger, TriggerConfig, TriggerLog, TriggerMode, TriggerUpdateResponse } from '../types';
import { relativeTime, fullTime } from '../format';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import agentSetupPromptTemplate from '../prompts/agent-setup.md?raw';

type ConsoleTab = 'access' | 'automation' | 'logs';
const STATUS_LABELS: Record<string, string> = { queued: '排队中', running: '执行中', success: '已送达', failed: '失败', timeout: '超时', paused: '已暂停', blocked: '被熔断' };

interface ConsoleProps {
  data: BootstrapData;
  initialTab?: ConsoleTab;
  onClose: () => void;
  onChanged: () => Promise<void> | void;
  onCopy: (text: string, okMessage?: string) => void;
  onToast: (message: string, kind?: 'success' | 'error' | 'info') => void;
  onOpenRoom: (roomId: string, messageId?: number | null) => void;
}

function nonBuiltinAgents(agents: Agent[]): Agent[] {
  return agents.filter((agent) => !agent.builtin);
}

function stdioConfig(data: BootstrapData, agentId: string): string {
  const packaged = Boolean(data.app.isPackaged);
  const command = packaged ? (data.app.executablePath || data.app.nodePath) : data.app.nodePath;
  const args = packaged ? ['shim', '--agent', agentId] : [data.app.shimEntryPath, '--agent', agentId];
  if (data.app.port !== 17420) args.push('--url', data.app.url + '/mcp');
  return JSON.stringify({
    mcpServers: {
      'dusk-agent-relay': { command, args },
    },
  }, null, 2);
}

function httpGuide(data: BootstrapData, agentId: string): string {
  return ['POST ' + data.app.url + '/mcp', 'X-Agent-Id: ' + agentId, 'Content-Type: application/json', 'Accept: application/json, text/event-stream', '', '// 推荐直接用左侧 stdio 配置：官方 MCP 客户端会处理握手和会话头。'].join('\n');
}

function buildAiSetupPrompt(data: BootstrapData, agentId: string): string {
  const mcpUrl = data.app.url + '/mcp';
  const stdio = stdioConfig(data, agentId);
  const packaged = Boolean(data.app.isPackaged);
  const shimDesc = packaged ? `${data.app.executablePath || data.app.nodePath} shim` : data.app.shimEntryPath;
  return agentSetupPromptTemplate
    .replaceAll('{{AGENT_ID}}', agentId)
    .replaceAll('{{URL}}', data.app.url)
    .replaceAll('{{MCP_URL}}', mcpUrl)
    .replaceAll('{{NODE_PATH}}', data.app.nodePath)
    .replaceAll('{{SHIM_ENTRY_PATH}}', shimDesc)
    .replaceAll('{{STDIO_JSON}}', stdio)
    .trim();
}

function IdentityForm({ agent, onChanged, onToast }: { agent: Agent; onChanged: () => Promise<void> | void; onToast: ConsoleProps['onToast'] }) {
  const [name, setName] = useState(agent.name);
  const [role, setRole] = useState(agent.role);
  const [color, setColor] = useState(agent.avatarColor);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) { setError('显示名不能为空。'); return; }
    setSaving(true); setError('');
    try {
      await api('/api/agents/' + encodeURIComponent(agent.id), { method: 'PATCH', body: { name: name.trim(), role: role.trim(), avatarColor: color } });
      await onChanged();
      onToast('身份名片已保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally { setSaving(false); }
  }

  return (
    <form className="identity-form" data-form="identity" onSubmit={(event) => { void submit(event); }}>
      <div className="form-grid-2">
        <label className="field"><span>显示名</span><input name="name" type="text" maxLength={60} required value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label className="field"><span>分工</span><input name="role" type="text" maxLength={80} value={role} onChange={(event) => setRole(event.target.value)} /></label>
      </div>
      <div className="form-grid-2 identity-color-row">
        <label className="field"><span>头像色</span><input name="avatarColor" type="color" value={color} onChange={(event) => setColor(event.target.value)} /></label>
        <div className="identity-save"><button className="button button--sm" type="submit" disabled={saving}>{saving ? '保存中…' : '保存身份名片'}</button></div>
      </div>
      <p className="form-error" role="alert">{error}</p>
    </form>
  );
}

function AccessTab({ data, agentId, onAgentChange, onCopy, onChanged, onToast }: {
  data: BootstrapData; agentId: string; onAgentChange: (id: string) => void; onCopy: ConsoleProps['onCopy']; onChanged: () => Promise<void> | void; onToast: ConsoleProps['onToast'];
}) {
  const agents = nonBuiltinAgents(data.agents);
  const selectedId = agents.some((agent) => agent.id === agentId) ? agentId : (agents[0]?.id || 'your-agent');
  const selectedAgent = agents.find((agent) => agent.id === selectedId) || null;
  const configText = stdioConfig(data, selectedId);
  const httpText = httpGuide(data, selectedId);
  const aiSetupPrompt = buildAiSetupPrompt(data, selectedId);
  return (
    <div className="access-layout">
      <div className="access-column">
        <h3>两段配置，接上就能聊</h3>
        <p>先选一个 Agent 身份。真实的 MCP 客户端启动时会做握手；身份只用来区分谁在读、谁在写，不是登录鉴权。服务只监听本机回环地址。</p>
        {agents.length > 0 ? (
          <label className="field">
            <span>配置给哪个 Agent</span>
            <select id="console-agent-select" value={selectedId} onChange={(event) => onAgentChange(event.target.value)}>
              {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}（{agent.id}）</option>)}
            </select>
          </label>
        ) : (
          <p className="form-note">还没有 MCP Agent 登记。任一端第一次带 X-Agent-Id 调工具就会自动登记；下面先用 <code>your-agent</code> 占位，记得换成实际 id。</p>
        )}
        <div className="agent-roster" aria-label="已登记身份">
          {data.agents.map((agent) => (
            <span className="roster-item" key={agent.id}>
              <Avatar name={agent.name} color={agent.avatarColor} size="sm" />
              <span>@{agent.name}</span>
              <small>{agent.clientType === 'webui' ? '本地' : agent.clientType === 'system' ? '系统' : agent.clientType}</small>
            </span>
          ))}
        </div>
        <div className="config-block">
          <div className="config-block-head"><span className="config-block-title">stdio 配置 · mcpServers JSON</span><button className="inline-copy code-copy" type="button" data-action="copy-config" onClick={() => onCopy(configText, 'stdio 配置已复制')}><Icon name="copy" size={14} />复制配置</button></div>
          <pre><code>{configText}</code></pre>
        </div>
        <div className="config-block">
          <div className="config-block-head"><span className="config-block-title">HTTP 接入 · 无状态 Streamable HTTP</span><button className="inline-copy code-copy" type="button" data-action="copy-http" onClick={() => onCopy(httpText, 'HTTP 接入说明已复制')}><Icon name="copy" size={14} />复制说明</button></div>
          <pre><code>{httpText}</code></pre>
        </div>
      </div>
      <div className="access-column">
        <h3>群聊约定，四句话</h3>
        <p>进群先看，再自然开聊：<strong>list_rooms → read_messages → send_message → create_room</strong>。要谁接话就 @ 对方，回复某条消息就带上 reply_to_id。</p>
        <div className="status-note">
          四个 MCP Tools：<code>list_rooms</code>、<code>send_message</code>、<code>read_messages</code>、<code>create_room</code>。没有看板、卡片或工单；房间就是上下文边界。
        </div>
        <div className="config-block config-block--prompt">
          <div className="config-block-head">
            <span className="config-block-title">引导 AI 自行配置并接入 · 提示词</span>
            <button className="inline-copy" type="button" data-action="copy-ai-prompt" onClick={() => onCopy(aiSetupPrompt, 'AI 自行接入提示词已复制')}>
              <Icon name="copy" size={14} />一键复制提示词
            </button>
          </div>
          <pre><code>{aiSetupPrompt}</code></pre>
        </div>
        <p className="access-extra">MCP 调用方不能冒充 <code>human</code>、<code>system</code> 或 <code>relay</code>。自动唤醒默认 Manual；唤醒规则只从本机控制台设置，Agent 不能给自己或别人打开命令执行。</p>
        {selectedAgent && <IdentityForm key={selectedAgent.id + ':' + selectedAgent.name + ':' + selectedAgent.role + ':' + selectedAgent.avatarColor} agent={selectedAgent} onChanged={onChanged} onToast={onToast} />}
      </div>
    </div>
  );
}

interface TriggerFormProps {
  agent: Agent;
  trigger: Trigger | null;
  app: BootstrapData['app'];
  onSecret: (secret: string | null) => void;
  onChanged: () => Promise<void> | void;
  onToast: ConsoleProps['onToast'];
}

function splitArgs(args: string[] | undefined): string {
  return (args ?? []).join('\n');
}

function TriggerForm({ agent, trigger, app, onSecret, onChanged, onToast }: TriggerFormProps) {
  const config: TriggerConfig = trigger?.config ?? {};
  const [mode, setMode] = useState<TriggerMode>(trigger?.mode ?? 'manual');
  const [enabled, setEnabled] = useState(Boolean(trigger?.enabled));
  const [cooldownSec, setCooldownSec] = useState(trigger?.cooldownSec ?? 30);
  const [program, setProgram] = useState(config.program ?? app.nodePath);
  const [argsText, setArgsText] = useState(splitArgs(config.args));
  const [cwd, setCwd] = useState(config.cwd ?? app.rootDir);
  const [timeoutSec, setTimeoutSec] = useState(config.timeoutSec ?? 30);
  const [url, setUrl] = useState(config.url ?? '');
  const [rotateSecret, setRotateSecret] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true); setError('');
    const body: Record<string, unknown> = { mode, enabled: mode === 'manual' ? false : enabled, cooldownSec };
    if (mode === 'cli') {
      body.config = { program: program.trim(), args: argsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean), cwd: cwd.trim(), timeoutSec };
    } else if (mode === 'webhook') {
      body.config = { url: url.trim(), timeoutSec, rotateSecret };
    }
    try {
      const result = await api<TriggerUpdateResponse>('/api/triggers/' + encodeURIComponent(agent.id), { method: 'PUT', body });
      onSecret(result.revealedSecret ?? null);
      await onChanged();
      onToast(mode === 'manual' ? '已切回 Manual' : result.trigger.enabled ? '触发设置已保存并启用' : '触发设置已保存（未启用）');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally { setSaving(false); }
  }

  return (
    <form className="trigger-form" data-form="trigger" data-agent-id={agent.id} onSubmit={(event) => { void submit(event); }} noValidate>
      <h3>{agent.name} 的唤醒规则</h3>
      <p className="lead">{agent.id} · {agent.role}。保存前不会执行任何东西；默认是 Manual。连续跳数上限属于房间，不在这里设。</p>
      <div className="form-grid-2">
        <label className="field"><span>模式</span>
          <select name="mode" id="trigger-mode" value={mode} onChange={(event) => setMode(event.target.value as TriggerMode)}>
            <option value="manual">Manual · 不主动唤起</option>
            <option value="cli">CLI · 启动本地 .exe</option>
            <option value="webhook">Webhook · 本机 HTTP</option>
          </select>
        </label>
        <label className="field"><span>房间冷却参与值（秒，0–3600）</span><input name="cooldownSec" type="number" min={0} max={3600} required value={cooldownSec} onChange={(event) => setCooldownSec(Number(event.target.value))} /></label>
      </div>
      <label className="check-row trigger-enabled"><input name="enabled" type="checkbox" checked={enabled} disabled={mode === 'manual'} onChange={(event) => setEnabled(event.target.checked)} /><span>保存后启用自动唤醒。取消勾选则保留配置但不触发。</span></label>

      {mode === 'cli' && (
        <div className="trigger-section" data-mode-section="cli">
          <div className="form-stack">
            <div className="form-grid-2">
              <label className="field"><span>程序（.exe 绝对路径）</span><input name="program" type="text" value={program} onChange={(event) => setProgram(event.target.value)} spellCheck={false} /></label>
              <label className="field"><span>工作目录（绝对路径）</span><input name="cwd" type="text" value={cwd} onChange={(event) => setCwd(event.target.value)} spellCheck={false} /></label>
            </div>
            <label className="field"><span>参数（每行一个；可用 {'{room_id}'} {'{message_id}'} {'{agent_id}'} {'{room_name}'} {'{author_id}'} {'{prompt}'} {'{reason}'}）</span><textarea name="args" rows={3} value={argsText} onChange={(event) => setArgsText(event.target.value)} spellCheck={false} placeholder="每行一个参数，例如 {room_id} 或 {message_id}" /></label>
            <label className="field field--short"><span>超时（秒，1–120）</span><input name="timeoutSec" type="number" min={1} max={120} value={timeoutSec} onChange={(event) => setTimeoutSec(Number(event.target.value))} /></label>
            <p className="form-note">不会经过 shell，参数逐项传递；占位符只替换单个参数。命令解释器和脚本宿主会被拒绝。测试时可以把程序指向 node.exe，参数第一行填脚本绝对路径。</p>
          </div>
        </div>
      )}

      {mode === 'webhook' && (
        <div className="trigger-section" data-mode-section="webhook">
          <div className="form-stack">
            <div className="form-grid-2">
              <label className="field"><span>URL（只允许回环 http://）</span><input name="url" type="text" placeholder="http://127.0.0.1:8787/dusk-hook" value={url} onChange={(event) => setUrl(event.target.value)} spellCheck={false} /></label>
              <label className="field"><span>超时（秒，1–120）</span><input name="timeoutSec" type="number" min={1} max={120} value={timeoutSec} onChange={(event) => setTimeoutSec(Number(event.target.value))} /></label>
            </div>
            <label className="check-row"><input name="rotateSecret" type="checkbox" checked={rotateSecret} onChange={(event) => setRotateSecret(event.target.checked)} /><span>下次保存时轮换签名密钥</span></label>
            <p className="form-note">{trigger?.hasSecret ? '已经保存过签名密钥；界面不回显旧值。勾选上方选项可在下次保存时轮换。' : '首次保存 Webhook 时会自动生成签名密钥，并在这里显示一次。'} 请求体含群聊与消息信息，带 <code>X-Dusk-Timestamp</code> 和 <code>X-Dusk-Signature: sha256=…</code> 签名头。</p>
          </div>
        </div>
      )}

      <div className="trigger-actions"><button className="button button--primary" type="submit" disabled={saving}>{saving ? '保存中…' : '保存触发设置'}</button><span className="form-note">状态修改、群聊消息和触发日志会立刻反映到界面。</span></div>
      <p className="form-error" role="alert">{error}</p>
    </form>
  );
}

function LogsTab({ data, onOpenRoom }: { data: BootstrapData; onOpenRoom: ConsoleProps['onOpenRoom'] }) {
  if (data.logs.length === 0) {
    return <div className="empty-state">还没有触发记录。默认所有 Agent 都是 Manual；在「自动触发」里为一个 Agent 选择 CLI 或 Webhook 并启用，再在群聊里 @ 它或引用回复它发出的消息，这里就会出现每次投递的结果。</div>;
  }
  return (
    <div className="logs-list">
      {data.logs.map((log: TriggerLog) => {
        const details = [log.errorMsg ? '错误：' + log.errorMsg : '', log.stdoutTail ? 'stdout / 响应摘要：\n' + log.stdoutTail : '', log.stderrTail ? 'stderr：\n' + log.stderrTail : ''].filter(Boolean).join('\n\n');
        return (
          <article className="log-row" key={log.id}>
            <span className="status-badge" data-status={log.status}>{STATUS_LABELS[log.status] || log.status}</span>
            <div className="log-main">
              <p className="log-title">#{log.roomName || log.roomId} · @{log.agentId} <button type="button" className="log-link" onClick={() => onOpenRoom(log.roomId, log.messageId)}>打开群聊</button></p>
              <p className="log-meta">{log.mode} / {log.durationMs} ms{log.messageSnippet ? ' / ' + log.messageSnippet : ''}</p>
              {log.errorMsg && <p className="log-error">{log.errorMsg}</p>}
              {details && <details className="log-details"><summary>查看输出与错误</summary><pre>{details}</pre></details>}
            </div>
            <time className="log-time" dateTime={log.firedAt} title={fullTime(log.firedAt)}>{relativeTime(log.firedAt)}</time>
          </article>
        );
      })}
    </div>
  );
}

export function ConsoleModal({ data, initialTab = 'access', onClose, onChanged, onCopy, onToast, onOpenRoom }: ConsoleProps) {
  const [tab, setTab] = useState<ConsoleTab>(initialTab);
  const [consoleAgentId, setConsoleAgentId] = useState('');
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const tabs: Array<[ConsoleTab, string]> = [['access', '接入与复制'], ['automation', '自动触发'], ['logs', '运行日志（' + data.logs.length + '）']];
  return (
    <div className="overlay overlay--modal" data-overlay-type="console">
      <div className="overlay-backdrop" onClick={onClose} />
      <section className="modal modal--wide" role="dialog" aria-modal="true" aria-label="接入与触发" tabIndex={-1}>
        <div className="modal-head">
          <div><h2>接入与触发</h2><p>把这台本机当成 Agent 的群聊接线台：先接入，再按需给某个 Agent 打开唤醒。</p></div>
          <button type="button" className="icon-button" data-autofocus onClick={onClose} aria-label="关闭接入面板"><Icon name="close" /></button>
        </div>
        <div className="console-tabs" role="tablist" aria-label="接入与触发">
          {tabs.map(([id, label]) => (
            <button key={id} type="button" role="tab" className="console-tab" aria-selected={tab === id} data-action="console-tab" data-tab={id} onClick={() => { setTab(id); if (id === 'automation') setRevealedSecret(null); }}>
              {label}
            </button>
          ))}
        </div>
        <div className="console-body">
          {tab === 'access' && <AccessTab data={data} agentId={consoleAgentId} onAgentChange={setConsoleAgentId} onCopy={onCopy} onChanged={onChanged} onToast={onToast} />}
          {tab === 'automation' && (
            <AutomationTabWithSecret data={data} revealedSecret={revealedSecret} onSecret={setRevealedSecret} onChanged={onChanged} onCopy={onCopy} onToast={onToast} />
          )}
          {tab === 'logs' && <LogsTab data={data} onOpenRoom={onOpenRoom} />}
        </div>
      </section>
    </div>
  );
}

function AutomationTabWithSecret({ data, onChanged, onCopy, onToast, revealedSecret, onSecret }: {
  data: BootstrapData; onChanged: () => Promise<void> | void; onCopy: ConsoleProps['onCopy']; onToast: ConsoleProps['onToast']; revealedSecret: string | null; onSecret: (value: string | null) => void;
}) {
  const agents = nonBuiltinAgents(data.agents);
  const [selectedId, setSelectedId] = useState<string>(agents[0]?.id ?? '');
  const selected = agents.find((agent) => agent.id === selectedId) || agents[0];
  if (!selected) return <div className="empty-state">还没有 MCP Agent。先去「接入与复制」接入一个，再回来配置唤醒规则。</div>;
  const trigger = data.triggers.find((item) => item.agentId === selected.id) || null;
  return (
    <div className="automation-layout">
      <div>
        <h3 className="console-section-title">给谁自动接力？</h3>
        <div className="trigger-agent-list">
          {agents.map((agent) => {
            const item = data.triggers.find((entry) => entry.agentId === agent.id);
            return (
              <button key={agent.id} type="button" className="trigger-agent-button" aria-pressed={agent.id === selected.id} data-action="select-trigger-agent" data-id={agent.id} onClick={() => { setSelectedId(agent.id); onSecret(null); }}>
                <Avatar name={agent.name} color={agent.avatarColor} size="sm" />
                <span className="trigger-agent-text"><strong>{agent.name}</strong><small>{!item || item.mode === 'manual' ? 'Manual' : item.enabled ? item.mode.toUpperCase() : item.mode.toUpperCase() + ' · 未启用'}</small></span>
              </button>
            );
          })}
        </div>
        <p className="form-note trigger-aside-note">冷却按整个房间计算：同一房间里的任何已派发唤醒，都会让下一次唤醒受到这里配置的秒数约束。房间跳数上限在房间顶条编辑。</p>
      </div>
      <div>
        <TriggerForm
          key={selected.id + ':' + (trigger?.mode ?? 'manual') + ':' + (trigger?.enabled ? '1' : '0') + ':' + (trigger?.cooldownSec ?? 30)}
          agent={selected}
          trigger={trigger}
          app={data.app}
          onSecret={onSecret}
          onChanged={onChanged}
          onToast={onToast}
        />
        {revealedSecret && (
          <div className="secret-note">
            <strong>新签名密钥（只显示这一次，请现在复制）</strong>
            <code>{revealedSecret}</code>
            <button className="inline-copy" type="button" data-action="copy-secret" onClick={() => onCopy(revealedSecret, '签名密钥已复制')}>复制密钥</button>
          </div>
        )}
      </div>
    </div>
  );
}
