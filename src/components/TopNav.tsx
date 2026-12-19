import React from 'react';
import { BookOpen, Camera, Headphones, Layers, Sparkles } from 'lucide-react';

export type AppTab = 'overview' | 'scan' | 'srs' | 'shadowing' | 'practice';

interface TopNavProps {
  activeTab: AppTab;
  onSelectTab: (tab: AppTab) => void;
  dueCount: number;
  userEmail: string | null;
  userName: string | null;
  authBusy: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
}

const NAV_ITEMS: Array<{ id: AppTab; label: string; shortLabel: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'overview', label: 'Tổng quan', shortLabel: 'Tổng quan', icon: BookOpen },
  { id: 'scan', label: 'Quét bảng', shortLabel: 'Quét bảng', icon: Camera },
  { id: 'srs', label: 'Ôn tập SRS', shortLabel: 'Ôn SRS', icon: Layers },
  { id: 'shadowing', label: 'Shadowing', shortLabel: 'Shadowing', icon: Headphones },
  { id: 'practice', label: 'Bài tập & AI', shortLabel: 'Luyện tập', icon: Sparkles },
];

export const TopNav: React.FC<TopNavProps> = ({
  activeTab,
  onSelectTab,
  dueCount,
  userEmail,
  userName,
  authBusy,
  onSignIn,
  onSignOut,
}) => {
  const shortUser = userName
    ? userName.split(' ')[0].slice(0, 14)
    : userEmail
      ? userEmail.split('@')[0].slice(0, 14)
      : '';

  return (
    <>
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-sm border-b border-slate-200">
        <div className="max-w-[1200px] mx-auto px-4 sm:px-6 h-14 md:h-16 flex items-center justify-between gap-8">
          {/* Zone 1: Single-element Brand Wordmark */}
          <button
            type="button"
            onClick={() => onSelectTab('overview')}
            className="font-display text-xl font-bold tracking-tight text-slate-950 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-600 rounded"
          >
            BoardLingo
          </button>

          {/* Zone 2: 5 Single-Line Clean Text Nav Links */}
          <nav aria-label="Điều hướng chính" className="hidden md:flex items-center gap-7">
            {NAV_ITEMS.map((item) => {
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectTab(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`relative py-5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:text-sky-700 ${
                    isActive
                      ? 'text-slate-950'
                      : 'text-slate-600 hover:text-slate-950'
                  }`}
                >
                  <span>{item.label}</span>
                  {item.id === 'srs' && dueCount > 0 && (
                    <span className="ml-1.5 font-mono text-xs text-amber-700 tabular-nums">
                      ({dueCount})
                    </span>
                  )}
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="absolute bottom-0 left-0 right-0 h-0.5 bg-sky-600"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: 1 Primary Action */}
          <div className="shrink-0">
            {userEmail ? (
              <button
                type="button"
                onClick={onSignOut}
                disabled={authBusy}
                title={`Đang đồng bộ Cloud (${userEmail}). Nhấn để đăng xuất.`}
                className="px-4 py-2 text-sm font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                {shortUser} · Đăng xuất
              </button>
            ) : (
              <button
                type="button"
                onClick={onSignIn}
                disabled={authBusy}
                className="px-4 py-2 text-sm font-medium text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                {authBusy ? 'Đang kết nối...' : 'Đồng bộ Google'}
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Mobile Bottom Tab Bar (<= 56px height, well below 15% mobile sticky cap) */}
      <nav
        aria-label="Điều hướng di động"
        className="md:hidden fixed bottom-0 left-0 right-0 z-30 bg-white border-t border-slate-200 px-1 py-1.5"
      >
        <div className="grid grid-cols-5 gap-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`flex flex-col items-center justify-center py-1.5 rounded-lg text-[11px] font-medium transition-colors whitespace-nowrap ${
                  isActive ? 'text-sky-700 bg-sky-50/70' : 'text-slate-600'
                }`}
              >
                <Icon className="w-4 h-4 mb-0.5" />
                <span className="truncate max-w-[64px]">
                  {item.shortLabel}
                  {item.id === 'srs' && dueCount > 0 ? ` (${dueCount})` : ''}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
    </>
  );
};
