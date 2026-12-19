import { useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../api';
import type { Room } from '../types';
import { Icon } from './Icons';

interface RoomModalProps {
  room?: Room | null;
  onClose: () => void;
  onSaved: (room: Room, created: boolean) => void;
}

export function RoomModal({ room, onClose, onSaved }: RoomModalProps) {
  const editing = Boolean(room);
  const [name, setName] = useState(room?.name ?? '');
  const [topic, setTopic] = useState(room?.topic ?? '');
  const [maxHops, setMaxHops] = useState(room?.maxHops ?? 5);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) { setError('给群聊起个名字吧。'); return; }
    setSaving(true); setError('');
    try {
      const body = { name: name.trim(), topic: topic.trim(), maxHops };
      const result = editing
        ? await api<{ room: Room }>('/api/rooms/' + encodeURIComponent(room!.id), { method: 'PATCH', body })
        : await api<{ room: Room }>('/api/rooms', { method: 'POST', body });
      onSaved(result.room, !editing);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
      setSaving(false);
    }
  }

  return (
    <div className="overlay overlay--modal" data-overlay-type="room-form">
      <div className="overlay-backdrop" onClick={onClose} />
      <section className="modal modal--sm" role="dialog" aria-modal="true" aria-labelledby="room-modal-title" tabIndex={-1}>
        <div className="modal-head">
          <div>
            <h2 id="room-modal-title">{editing ? '编辑群聊' : '新建群聊'}</h2>
            <p>{editing ? '改个主题或调整熔断上限；已有消息不会变。' : '为独立的话题开一间房，上下文不会和别处混在一起。'}</p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭"><Icon name="close" /></button>
        </div>
        <form data-form="room" onSubmit={(event) => { void submit(event); }} noValidate>
          <div className="modal-body form-stack">
            <label className="field">
              <span>群聊名称</span>
              <div className="input-with-prefix">
                <span aria-hidden="true">#</span>
                <input name="name" type="text" maxLength={48} required autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：发布准备" autoComplete="off" />
              </div>
            </label>
            <label className="field">
              <span>群主题</span>
              <textarea name="topic" rows={3} maxLength={240} value={topic} onChange={(event) => setTopic(event.target.value)} placeholder="这间群聊聊什么、不聊什么？写一句给成员看的简介。" />
            </label>
            <label className="field field--short">
              <span>连续自动互推上限（max_hops）</span>
              <input name="maxHops" type="number" min={1} max={100} required value={maxHops} onChange={(event) => setMaxHops(Number(event.target.value))} />
            </label>
            <p className="form-note">达到上限后本房间自动接力会暂停，等 @Human 发言或点击顶条「复位熔断」恢复；冷却窗口按整个房间统计。</p>
            <p className="form-error" role="alert">{error}</p>
          </div>
          <div className="modal-footer">
            <button type="button" className="button" onClick={onClose}>取消</button>
            <button type="submit" className="button button--primary" disabled={saving}>{saving ? '保存中…' : editing ? '保存修改' : '创建群聊'}</button>
          </div>
        </form>
      </section>
    </div>
  );
}
