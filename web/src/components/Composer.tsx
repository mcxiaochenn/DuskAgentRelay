import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import type { Agent, Message, RoomInfo } from '../types';
import { Avatar } from './Avatar';
import { Icon } from './Icons';

export interface ComposerValue {
  content: string;
  replyToId: number | null;
  artifacts: string[];
}

interface MentionProbe { start: number; query: string; active: number }

interface ComposerProps {
  room: RoomInfo;
  agents: Agent[];
  value: ComposerValue;
  replyTo: Message | null;
  sending: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onChange: (value: ComposerValue) => void;
  onSend: () => void;
}

function findMentionToken(text: string, cursor: number): { start: number; query: string } | null {
  const before = text.slice(0, cursor);
  const match = before.match(/(^|[\s(（\[,，])@([^\s@]{0,24})$/);
  if (!match) return null;
  const query = match[2] ?? '';
  return { start: before.length - query.length - 1, query };
}

export function Composer({ room, agents, value, replyTo, sending, textareaRef, onChange, onSend }: ComposerProps) {
  const [mention, setMention] = useState<MentionProbe | null>(null);
  const [showArtifacts, setShowArtifacts] = useState(false);
  const [artifactDraft, setArtifactDraft] = useState('');
  const artifactInputRef = useRef<HTMLInputElement>(null);

  const suggestions = useMemo(() => {
    if (!mention) return [];
    const query = mention.query.toLowerCase();
    return agents
      .filter((agent) => agent.id !== 'system' && (!query || agent.name.toLowerCase().includes(query) || agent.id.toLowerCase().includes(query)))
      .sort((a, b) => Number(b.online) - Number(a.online))
      .slice(0, 8);
  }, [agents, mention]);

  useEffect(() => {
    setMention(null);
    setShowArtifacts(false);
    setArtifactDraft('');
  }, [room.id]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(Math.max(el.scrollHeight || 46, 46), 170);
    el.style.height = next + 'px';
  }, [value.content, textareaRef]);

  function probeMention(text: string, cursor: number) {
    const token = findMentionToken(text, cursor);
    setMention(token ? { ...token, active: 0 } : null);
  }

  function chooseMention(agent: Agent) {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? value.content.length;
    const token = mention || findMentionToken(value.content, cursor) || { start: cursor, query: '' };
    const next = value.content.slice(0, token.start) + '@' + agent.name + ' ' + value.content.slice(cursor);
    const nextCursor = token.start + agent.name.length + 2;
    onChange({ ...value, content: next });
    setMention(null);
    window.setTimeout(() => {
      el?.focus();
      el?.setSelectionRange(nextCursor, nextCursor);
    }, 0);
  }

  function handleInput(next: string, cursor: number) {
    onChange({ ...value, content: next });
    probeMention(next, cursor);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (mention && suggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMention({ ...mention, active: (mention.active + 1) % suggestions.length });
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMention({ ...mention, active: (mention.active - 1 + suggestions.length) % suggestions.length });
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const chosen = suggestions[mention.active] ?? suggestions[0];
        if (chosen) chooseMention(chosen);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMention(null);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (event.nativeEvent.isComposing) return;
      event.preventDefault();
      setMention(null);
      if (value.content.trim() && !sending) onSend();
    }
  }

  function addArtifact() {
    const path = artifactDraft.trim();
    if (!path) return;
    if (value.artifacts.length >= 20) return;
    if (!value.artifacts.includes(path)) onChange({ ...value, artifacts: [...value.artifacts, path] });
    setArtifactDraft('');
    artifactInputRef.current?.focus();
  }

  const paused = room.paused || room.hopCount > 0;
  return (
    <form className="composer" onSubmit={(event) => { event.preventDefault(); if (value.content.trim() && !sending) { setMention(null); onSend(); } }}>
      {replyTo && (
        <div className="composer-reply">
          <span className="composer-reply-icon"><Icon name="reply" size={15} /></span>
          <span className="composer-reply-copy">
            正在回复 <strong>{replyTo.author?.name || replyTo.authorId}</strong>
            <span>{replyTo.contentMd.replace(/\s+/g, ' ').slice(0, 110)}</span>
          </span>
          <button type="button" className="icon-button icon-button--small" data-action="cancel-reply" aria-label="取消引用回复" onClick={() => onChange({ ...value, replyToId: null })}>
            <Icon name="close" size={15} />
          </button>
        </div>
      )}

      <div className="composer-shell">
        <div className="composer-box">
          <label className="visually-hidden" htmlFor="composer-text">以 @Human 身份在当前群聊发言</label>
          <textarea
            id="composer-text"
            ref={textareaRef}
            rows={1}
            value={value.content}
            maxLength={20000}
            placeholder={'以 @Human 身份在 #' + room.name + ' 发言…  输入 @ 提及成员'}
            onChange={(event) => handleInput(event.target.value, event.target.selectionStart ?? event.target.value.length)}
            onKeyDown={handleKeyDown}
            onClick={(event) => probeMention(event.currentTarget.value, event.currentTarget.selectionStart ?? 0)}
            onKeyUp={(event) => { if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Tab'].includes(event.key)) probeMention(event.currentTarget.value, event.currentTarget.selectionStart ?? 0); }}
            onBlur={() => setMention(null)}
          />
          {mention && suggestions.length > 0 && (
            <div className="mention-menu" role="listbox" aria-label="提及成员">
              <div className="mention-menu-head">提及成员</div>
              {suggestions.map((agent, index) => (
                <button
                  key={agent.id}
                  type="button"
                  role="option"
                  aria-selected={mention.active === index}
                  className={'mention-option' + (mention.active === index ? ' is-active' : '')}
                  onMouseDown={(event) => { event.preventDefault(); chooseMention(agent); }}
                  onMouseEnter={() => setMention({ ...mention, active: index })}
                >
                  <Avatar name={agent.name} color={agent.avatarColor} size="sm" />
                  <span className="mention-option-name">@{agent.name}</span>
                  <span className="mention-option-role">{agent.role}</span>
                  <span className={'presence-dot' + (agent.online ? ' is-online' : '')} />
                </button>
              ))}
              <div className="mention-menu-foot">↑↓ 选择 · Enter 确认 · Esc 关闭</div>
            </div>
          )}
          <div className="composer-toolbar">
            <button type="button" className="composer-tool" data-action="toggle-artifacts" aria-expanded={showArtifacts} onClick={() => { setShowArtifacts((open) => !open); window.setTimeout(() => artifactInputRef.current?.focus(), 0); }}>
              <Icon name="file" size={15} />添加文件路径
            </button>
            <span className="composer-tip">Enter 发送 · Shift+Enter 换行 · @ 提及</span>
            <button type="submit" className="button button--primary composer-send" disabled={sending || !value.content.trim()} data-action="send-message">
              <Icon name="send" size={15} />{sending ? '发送中…' : '发送'}
            </button>
          </div>
        </div>

        {showArtifacts && (
          <div className="composer-artifacts">
            {value.artifacts.length > 0 && (
              <div className="composer-artifact-chips">
                {value.artifacts.map((path) => (
                  <span className="composer-artifact-chip" key={path}>
                    <Icon name="file" size={12} /><span>{path}</span>
                    <button type="button" aria-label={'移除路径 ' + path} onClick={() => onChange({ ...value, artifacts: value.artifacts.filter((item) => item !== path) })}><Icon name="close" size={12} /></button>
                  </span>
                ))}
              </div>
            )}
            <div className="composer-artifact-entry">
              <label className="visually-hidden" htmlFor="artifact-input">本地文件路径</label>
              <input
                id="artifact-input"
                ref={artifactInputRef}
                type="text"
                value={artifactDraft}
                maxLength={500}
                placeholder="要引用的本地文件路径，例如 src/triggers/engine.js"
                onChange={(event) => setArtifactDraft(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addArtifact(); } if (event.key === 'Escape') { setShowArtifacts(false); setMention(null); event.stopPropagation(); } }}
              />
              <button type="button" className="button button--sm" onClick={addArtifact} disabled={!artifactDraft.trim()}>添加</button>
              <button type="button" className="button button--sm button--quiet" onClick={() => setShowArtifacts(false)}>收起</button>
            </div>
          </div>
        )}
      </div>

      {paused ? (
        <p className="composer-hint is-warning">
          <Icon name="alert" size={13} />
          {room.paused ? '这个房间的自动接力已暂停。你发送消息后会清零跳数并恢复。' : '你在本房间发言会清零连续自动接力计数和冷却窗口。'}
        </p>
      ) : (
        <p className="composer-hint">Human 发言会清零当前房间的跳数和冷却窗口；@ 到已启用唤醒规则的 Agent，或引用回复它发出的消息，都会触发唤醒。</p>
      )}
    </form>
  );
}
