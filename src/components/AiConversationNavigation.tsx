import { useEffect, useRef, useState, type RefObject } from 'react';
import { Tooltip } from 'antd';
import { ArrowDownOutlined } from '@ant-design/icons';
import { getSetting, setSetting } from '../db/settings';
import { observeResize } from '../observeResize';

type Turn = { key: string; text: string };
type ScrollArea = RefObject<HTMLDivElement | null>;
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.motion === 'off' || document.documentElement.dataset.lowfx === 'on';

export function AiConversationRail({ turns, scrollRef, sessionId, loading, onJump, onLatest }: {
  turns: Turn[]; scrollRef: ScrollArea; sessionId: number | null; loading: boolean; onJump: () => void; onLatest: () => void;
}) {
  const [active, setActive] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const keys = turns.map(turn => turn.key).join('|');
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || loading) return;
    const nodes = Array.from(scroll.querySelectorAll<HTMLElement>('[data-ai-user-turn]'));
    let frame = 0;
    const update = () => {
      frame = 0;
      const top = scroll.getBoundingClientRect().top + 32;
      let current = nodes[0]?.dataset.aiUserTurn || '';
      for (const node of nodes) {
        if (node.getBoundingClientRect().top > top) break;
        current = node.dataset.aiUserTurn || current;
      }
      if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 8) current = nodes.at(-1)?.dataset.aiUserTurn || current;
      setActive(current);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    scroll.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    schedule();
    return () => { scroll.removeEventListener('scroll', schedule); window.removeEventListener('resize', schedule); cancelAnimationFrame(frame); };
  }, [keys, sessionId, loading, scrollRef]);
  useEffect(() => {
    const list = listRef.current, marker = list?.querySelector('.is-active');
    if (!list || !marker) return;
    const area = list.getBoundingClientRect(), item = marker.getBoundingClientRect();
    if (item.top < area.top) list.scrollTop += item.top - area.top;
    else if (item.bottom > area.bottom) list.scrollTop += item.bottom - area.bottom;
  }, [active]);
  if (!turns.length || loading) return null;
  const jump = (key: string, keyboard: boolean) => {
    const scroll = scrollRef.current;
    const target = Array.from(scroll?.querySelectorAll<HTMLElement>('[data-ai-user-turn]') || []).find(node => node.dataset.aiUserTurn === key);
    if (!scroll || !target) return;
    onJump();
    setActive(key);
    // Immediate positioning keeps keyboard navigation quick and never restarts auto-follow.
    scroll.scrollTo({ top: scroll.scrollTop + target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12,
      behavior: keyboard || reducedMotion() ? 'instant' : 'smooth' });
  };
  return <nav className="local-ai-message-rail" aria-label="定位已发送的消息">
    <div ref={listRef} className="local-ai-message-rail-list">
      {turns.map((turn, index) => <Tooltip key={turn.key} placement="right" trigger={['hover', 'focus']} mouseEnterDelay={0.15}
        classNames={{root:'local-ai-message-tooltip'}}
        title={<div className="local-ai-message-preview"><strong>第 {index + 1} 条消息</strong><span>{turn.text.slice(0, 240)}</span></div>}>
        <button type="button" className={`local-ai-message-marker ${active === turn.key ? 'is-active' : ''}`}
          aria-label={`定位第 ${index + 1} 条消息：${turn.text.slice(0, 60)}`} aria-current={active === turn.key ? 'location' : undefined}
          onClick={event => jump(turn.key, event.detail === 0)}><span /></button>
      </Tooltip>)}
    </div>
    <Tooltip title="回到最新消息" placement="right"><button type="button" className="local-ai-message-latest" aria-label="回到最新消息" onClick={onLatest}><ArrowDownOutlined /></button></Tooltip>
  </nav>;
}

const defaultWidth = 860;
let widthSave=Promise.resolve();
function saveWidthPreference(value:string) {widthSave=widthSave.then(()=>setSetting('ai_conversation_width',value)).catch(()=>{});}
const storedWidth = () => { try { const value = Number(localStorage.getItem('ai-conversation-width')); return value >= 620 && value <= 1400 ? value : defaultWidth; } catch { return defaultWidth; } };

export function AiConversationResizeHandles({ rootRef }: { rootRef: ScrollArea }) {
  const [width, setWidth] = useState(storedWidth);
  const [bounds, setBounds] = useState({ min: 620, max: 1400 });
  const current = useRef(width);
  const preference = useRef(width);
  const adjusted = useRef(false);
  const drag = useRef<{ pointerId: number; x: number; width: number; direction: number } | null>(null);
  const frame = useRef(0);
  const fit = (value: number) => {
    const max = Math.min(1400, Math.max(200, (rootRef.current?.clientWidth || window.innerWidth) - 72));
    return Math.max(Math.min(620, max), Math.min(max, value));
  };
  const apply = (value: number) => {
    preference.current = Math.max(620, Math.min(1400, value));
    current.current = fit(value);
    rootRef.current?.style.setProperty('--ai-conversation-width', `${current.current}px`);
  };
  const commit = () => {
    // Pointer-up can arrive before the last animation frame, especially over remote desktop.
    if (frame.current) apply(current.current);
    cancelAnimationFrame(frame.current); frame.current = 0;
    current.current = fit(current.current);
    rootRef.current?.style.setProperty('--ai-conversation-width', `${current.current}px`);
    setWidth(current.current);
    try { localStorage.setItem('ai-conversation-width', String(preference.current)); } catch { /* The current width still works. */ }
    saveWidthPreference(String(preference.current));
    drag.current = null;
    rootRef.current?.classList.remove('local-ai-is-resizing');
  };
  useEffect(() => {
    const root = rootRef.current;
    const resize = () => {
      const max = Math.min(1400, Math.max(200, (root?.clientWidth || window.innerWidth) - 72));
      const value = Math.max(Math.min(620, max), Math.min(max, preference.current));
      current.current = value;
      root?.style.setProperty('--ai-conversation-width', `${value}px`);
      setBounds({ min: Math.min(620, max), max }); setWidth(value);
    };
    // Follow the real surface, including delayed transitions and display-size changes.
    root?.style.setProperty('--ai-conversation-width', `${current.current}px`);
    const stop = observeResize(root ? [root] : [], resize);
    let active=true;
    void getSetting('ai_conversation_width').then(saved=>{
      const value=Number(saved);if(!active || adjusted.current || value<620 || value>1400 || !Number.isFinite(value))return;
      preference.current=value;try{localStorage.setItem('ai-conversation-width',String(value));}catch{}resize();
    }).catch(()=>{});
    window.addEventListener('resize', resize);
    return () => { active=false;stop(); cancelAnimationFrame(frame.current); window.removeEventListener('resize', resize); root?.classList.remove('local-ai-is-resizing'); };
  }, [rootRef]);
  return <>{(['left', 'right'] as const).map(side => <div key={side} className={`local-ai-reading-grip is-${side}`}
    role="separator" tabIndex={0} aria-orientation="vertical" aria-label={`调整对话宽度（${side === 'left' ? '左侧' : '右侧'}）`}
    aria-valuemin={bounds.min} aria-valuemax={bounds.max} aria-valuenow={Math.round(width)} aria-valuetext={`${Math.round(width)} 像素`}
    title="拖动调整阅读宽度，双击复位；方向键也可调整"
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary || drag.current) return;
      adjusted.current=true;
      event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pointerId: event.pointerId, x: event.clientX, width: current.current, direction: side === 'left' ? -1 : 1 };
      rootRef.current?.classList.add('local-ai-is-resizing');
    }}
    onPointerMove={event => {
      const start = drag.current; if (!start || start.pointerId !== event.pointerId) return;
      current.current = fit(start.width + (event.clientX - start.x) * 2 * start.direction);
      if (!frame.current) frame.current = requestAnimationFrame(() => { frame.current = 0; apply(current.current); });
    }}
    onPointerUp={commit} onPointerCancel={commit} onLostPointerCapture={() => { if (drag.current) commit(); }} onDoubleClick={() => { adjusted.current=true;apply(defaultWidth); commit(); }}
    onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      adjusted.current=true;
      apply(event.key === 'Home' ? defaultWidth : event.key === 'End' ? bounds.max : current.current + (event.key === 'ArrowRight' ? 1 : -1) * (side === 'left' ? -1 : 1) * (event.shiftKey ? 80 : 40));
      commit();
    }}><span /></div>)}</>;
}
