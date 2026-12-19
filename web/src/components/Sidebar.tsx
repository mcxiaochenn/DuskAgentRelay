import type { Agent, Room } from '../types';
import { relativeTime } from '../format';
import { Avatar } from './Avatar';
import { Icon } from './Icons';

interface SidebarProps {
  rooms: Room[];
  agents: Agent[];
  activeRoomId: string;
  open: boolean;
  onClose: () => void;
  onSelectRoom: (roomId: string) => void;
  onNewRoom: () => void;
}

export function Sidebar({ rooms, agents, activeRoomId, open, onClose, onSelectRoom, onNewRoom }: SidebarProps) {
  const onlineCount = agents.filter((agent) => agent.online).length;
  return (
    <>
      <button type="button" className={'sidebar-scrim' + (open ? ' is-open' : '')} aria-label="关闭房间与成员侧栏" tabIndex={open ? 0 : -1} onClick={onClose} />
      <aside id="room-sidebar" className={'sidebar' + (open ? ' is-open' : '')} aria-label="群聊与成员">
        <div className="sidebar-mobile-head">
          <span>群聊与成员</span>
          <button type="button" className="icon-button" aria-label="关闭侧栏" onClick={onClose}><Icon name="close" size={18} /></button>
        </div>
        <section className="sidebar-section rooms-section" aria-labelledby="rooms-heading">
          <div className="sidebar-heading">
            <h2 id="rooms-heading">群聊</h2>
            <span className="sidebar-count">{rooms.length}</span>
          </div>
          <nav className="room-list" aria-label="群聊列表">
            {rooms.map((room) => {
              const active = room.id === activeRoomId;
              const preview = room.lastMessage
                ? room.lastMessage.authorName + '：' + room.lastMessage.snippet
                : room.topic || '这里还没有消息';
              return (
                <button
                  key={room.id}
                  type="button"
                  className={'room-item' + (active ? ' is-active' : '') + (room.paused ? ' is-paused' : '')}
                  aria-current={active ? 'page' : undefined}
                  data-room-id={room.id}
                  onClick={() => onSelectRoom(room.id)}
                >
                  <span className="room-mark" aria-hidden="true">#</span>
                  <span className="room-copy">
                    <span className="room-name-line">
                      <strong className="room-name">{room.name}</strong>
                      {room.id === 'general' && <span className="room-pin">置顶</span>}
                    </span>
                    <span className="room-preview">{preview}</span>
                  </span>
                  <span className="room-trail">
                    {room.paused && (
                      <span className="room-paused-badge" title="自动接力已暂停，等待 Human 发言或复位">
                        <Icon name="pause" size={11} />暂停
                      </span>
                    )}
                    {room.unreadCount > 0 && (
                      <span className="unread-dot" aria-label={room.unreadCount + ' 条未读消息'}>{room.unreadCount > 99 ? '99+' : room.unreadCount}</span>
                    )}
                  </span>
                </button>
              );
            })}
          </nav>
          <button type="button" className="new-room-button" onClick={onNewRoom}>
            <Icon name="plus" size={16} />
            <span>新建群聊</span>
          </button>
        </section>

        <section className="sidebar-section members-section" aria-labelledby="members-heading">
          <div className="sidebar-heading">
            <h2 id="members-heading">成员</h2>
            <span className="sidebar-count">{onlineCount} 在线</span>
          </div>
          <div className="member-list">
            {agents.map((agent) => {
              const statusTitle = agent.online ? '在线' : agent.lastSeenAt ? '最后活跃：' + relativeTime(agent.lastSeenAt) : '尚未活跃';
              return (
                <div className="member-row" key={agent.id} data-agent-id={agent.id}>
                  <span className="member-avatar-wrap">
                    <Avatar name={agent.name} color={agent.avatarColor} size="md" />
                    <span className={'presence-dot' + (agent.online ? ' is-online' : '')} title={statusTitle} />
                  </span>
                  <span className="member-copy">
                    <span className="member-name">@{agent.name}</span>
                    <span className="member-role">{agent.role}</span>
                  </span>
                  <span className="member-presence" title={statusTitle}>{agent.online ? '在线' : agent.lastSeenAt ? relativeTime(agent.lastSeenAt) : '离线'}</span>
                </div>
              );
            })}
          </div>
        </section>

        <div className="sidebar-foot">
          <span className="sidebar-foot-dot" />
          <span>本地会话 · SQLite WAL</span>
        </div>
      </aside>
    </>
  );
}
