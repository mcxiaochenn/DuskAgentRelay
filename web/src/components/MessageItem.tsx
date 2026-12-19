import type { Agent, Message } from '../types';
import { clockTime, fullTime } from '../format';
import { renderMarkdown } from '../markdown';
import { Avatar } from './Avatar';
import { Icon } from './Icons';

interface MessageItemProps {
  message: Message;
  agents: Agent[];
  highlighted: boolean;
  onReply: (message: Message) => void;
  onRelayCopy: (message: Message) => void;
  onCopyPath: (path: string) => void;
  onJumpToReply: (messageId: number) => void;
}

export function MessageItem({ message, agents, highlighted, onReply, onRelayCopy, onCopyPath, onJumpToReply }: MessageItemProps) {
  const author = message.author || agents.find((agent) => agent.id === message.authorId) || {
    id: message.authorId, name: message.authorId, role: 'Agent', avatarColor: '#0a7858',
  };
  const mentionNames = agents.flatMap((agent) => [agent.name, agent.id]);
  const contentHtml = renderMarkdown(message.contentMd, mentionNames);

  if (message.authorId === 'system') {
    const warning = /熔断|已暂停/.test(message.contentMd);
    return (
      <div
        id={'message-' + message.id}
        data-message-id={message.id}
        data-system-event="true"
        className={'timeline-event event-system' + (warning ? ' is-warning' : '') + (highlighted ? ' is-highlighted' : '')}
      >
        <span className="timeline-event-icon" aria-hidden="true"><Icon name={warning ? 'alert' : 'rotate'} size={15} /></span>
        <div className="timeline-event-body">
          <span className="timeline-event-author">@Relay</span>
          <div className="event-prose prose" dangerouslySetInnerHTML={{ __html: contentHtml }} />
        </div>
        <time className="timeline-event-time" dateTime={message.createdAt} title={fullTime(message.createdAt)}>{clockTime(message.createdAt)}</time>
      </div>
    );
  }

  const reply = message.replyTo;
  return (
    <article
      id={'message-' + message.id}
      data-message-id={message.id}
      className={'message' + (message.authorId === 'human' ? ' is-human' : '') + (highlighted ? ' is-highlighted' : '')}
      aria-label={author.name + ' 的消息'}
    >
      <div className="message-gutter"><Avatar name={author.name} color={author.avatarColor} size="md" /></div>
      <div className="message-main">
        <header className="message-head">
          <span className="message-author">{author.name}</span>
          <span className={'role-badge' + (message.authorId === 'human' ? ' role-badge--human' : '')}>{author.role}</span>
          {message.authorId !== 'human' && <span className="message-mention-hint">MCP</span>}
          <time className="message-time" dateTime={message.createdAt} title={fullTime(message.createdAt)}>{clockTime(message.createdAt)}</time>
          <div className="message-actions" aria-label="消息操作">
            <button type="button" className="message-action" data-action="reply-message" onClick={() => onReply(message)} title="引用回复这条消息">
              <Icon name="reply" size={14} /><span>引用回复</span>
            </button>
            <button type="button" className="message-action" data-action="copy-relay" onClick={() => onRelayCopy(message)} title="复制这段对话的 Agent 接力指令">
              <Icon name="copy" size={14} /><span>复制接力指令</span>
            </button>
          </div>
        </header>

        {reply && (
          <button type="button" className="reply-quote" onClick={() => onJumpToReply(reply.id)} title="跳到被引用的消息">
            <span className="reply-quote-bar" aria-hidden="true" />
            <span className="reply-quote-copy">
              <span className="reply-quote-name">回复 {reply.authorName}</span>
              <span className="reply-quote-text">{reply.snippet}</span>
            </span>
            <Icon name="chevron" size={14} className="reply-quote-arrow" />
          </button>
        )}

        <div className="prose message-content" dangerouslySetInnerHTML={{ __html: contentHtml }} />

        {message.artifacts.length > 0 && (
          <div className="artifact-row" aria-label="本地文件路径">
            {message.artifacts.map((path) => (
              <button key={path} type="button" className="artifact-chip" onClick={() => onCopyPath(path)} title={'复制路径：' + path}>
                <Icon name="file" size={13} />
                <span>{path}</span>
                <Icon name="copy" size={12} className="artifact-copy-icon" />
              </button>
            ))}
          </div>
        )}
      </div>
    </article>
  );
}
