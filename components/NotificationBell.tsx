'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { useClickOutside } from '@/hooks/useClickOutside';
import styles from './NotificationBell.module.css';
import { createClient } from '@/utils/supabase/client';
import { markAsRead, markAllRead } from '@/app/actions/notifications';
import { useLanguage } from '@/context/LanguageContext';

type NotificationRow = {
  id: string;
  type: string;
  title: string | null;
  message: string | null;
  link: string | null;
  is_read: boolean;
  actor_name: string | null;
  actor_avatar: string | null;
  actor_count: number | null;
  updated_at: string;
};

type NotificationsDict = ReturnType<typeof useLanguage>['t']['notifications'];

function renderText(n: NotificationRow, nt: NotificationsDict): string {
  const others = (n.actor_count ?? 1) - 1;
  const namePart = n.actor_name ?? nt.someone;
  const suffix = others > 0 ? ` ${nt.andOthers.replace('{count}', String(others))}` : '';
  switch (n.type) {
    case 'comment_like':
      return `${namePart}${suffix} ${nt.commentLike}`;
    case 'comment_reply':
      return `${namePart} ${nt.commentReply}`;
    case 'post_comment':
      return `${namePart} ${nt.postComment}`;
    case 'post_like':
      return `${namePart}${suffix} ${nt.postLike}`;
    case 'assignment_graded':
      return n.title ?? nt.assignmentGraded;
    default:
      return n.title ?? n.message ?? nt.defaultText;
  }
}

export default function NotificationBell() {
  const [items, setItems] = useState<NotificationRow[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const supabase = createClient();
  const { t } = useLanguage();

  useClickOutside(dropdownRef, () => {
    if (isOpen) setIsOpen(false);
  });

  const fetchAll = async () => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;
    // Explicit columns: omit actor_ids (uuid[]) which the UI never uses but
    // would otherwise leak the full list of users who interacted with the
    // notification target to the browser network tab.
    const { data } = await supabase
      .from('notifications_with_actor')
      .select('id, type, title, message, link, is_read, actor_name, actor_avatar, actor_count, updated_at')
      .eq('user_id', user.id)
      .order('updated_at', { ascending: false })
      .limit(20);
    if (data) setItems(data as NotificationRow[]);
  };

  useEffect(() => {
    const controller = new AbortController()
    let channel: ReturnType<typeof supabase.channel> | null = null

    // Fallback poll every 5 min in case Realtime fails to connect.
    const fallbackInterval = setInterval(() => {
      if (controller.signal.aborted) return
      fetchAll()
    }, 5 * 60 * 1000)

    ;(async () => {
      if (controller.signal.aborted) return
      await fetchAll()
      if (controller.signal.aborted) return

      const { data: { user } } = await supabase.auth.getUser()
      if (!user || controller.signal.aborted) return

      channel = supabase
        .channel(`notifications:${user.id}`)
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'notifications',
            filter: `user_id=eq.${user.id}`,
          },
          () => {
            if (!controller.signal.aborted) fetchAll()
          }
        )
        .subscribe()

      // If cleanup ran while we were awaiting subscribe, tear down now.
      if (controller.signal.aborted && channel) {
        supabase.removeChannel(channel)
        channel = null
      }
    })()

    return () => {
      controller.abort()
      clearInterval(fallbackInterval)
      if (channel) {
        supabase.removeChannel(channel)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const unreadCount = items.filter(i => !i.is_read).length;

  const handleClick = async (n: NotificationRow) => {
    setItems(prev => prev.map(i => i.id === n.id ? { ...i, is_read: true } : i));
    await markAsRead(n.id);
    setIsOpen(false);
    if (n.link) router.push(n.link);
  };

  const handleMarkAll = async () => {
    setItems(prev => prev.map(i => ({ ...i, is_read: true })));
    await markAllRead();
  };

  return (
    <div className={styles.container} ref={dropdownRef}>
      <button
        className={styles.bell}
        onClick={() => setIsOpen(!isOpen)}
        aria-label={t.notifications.ariaLabel}
        aria-expanded={isOpen}
        aria-controls="notifications-dropdown"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"
          fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
          style={{ display: 'block' }}
        >
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        {unreadCount > 0 && <span className={styles.badge}>{unreadCount}</span>}
      </button>

      {isOpen && (
        <div className={styles.dropdown} id="notifications-dropdown">
          <div className={styles.header}>
            <h3 className={styles.title}>{t.notifications.title}</h3>
            {unreadCount > 0 && (
              <button className={styles.markAllBtn} onClick={handleMarkAll}>
                {t.notifications.markAllRead}
              </button>
            )}
          </div>
          {items.length === 0 ? (
            <p className={styles.empty}>{t.notifications.empty}</p>
          ) : (
            <ul className={styles.list}>
              {items.map((n) => (
                <li
                  key={n.id}
                  className={`${styles.item} ${!n.is_read ? styles.unread : ''}`}
                  onClick={() => handleClick(n)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleClick(n);
                    }
                  }}
                  role="button"
                  tabIndex={0}
                >
                  {renderText(n, t.notifications)}
                  {n.type === 'generic' && n.title && n.message && (
                    <p className={styles.itemMessage}>{n.message}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
