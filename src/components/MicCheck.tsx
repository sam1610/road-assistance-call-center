/**
 * MicCheck — Pre-call microphone status panel
 *
 * Renders above the "Start Call" button inside RoadAssistWidget.
 * Shows status badge, bilingual message, live level meter, retry/chat buttons.
 */

import React from 'react';
import type { MicStatus, MicMessages } from '../hooks/useMicrophoneCheck';

interface MicCheckProps {
  status:     MicStatus;
  messages:   MicMessages | null;
  levelPct:   number;
  isTesting:  boolean;
  lang:       'en' | 'ar';
  onTest:     () => void;
  onRetry:    () => void;
  onUseChat:  () => void;
}

const STATUS_COLOR: Record<MicStatus, string> = {
  idle:             '#64748b',
  checking:         '#fbbf24',
  ready:            '#4ade80',
  denied:           '#f87171',
  'no-device':      '#fb923c',
  'in-app-browser': '#c084fc',
};

const STATUS_ICON: Record<MicStatus, string> = {
  idle:             '🎙',
  checking:         '⏳',
  ready:            '✅',
  denied:           '🚫',
  'no-device':      '🎙',
  'in-app-browser': '⚠️',
};

const PROMPT: Record<'en' | 'ar', string> = {
  en: 'Microphone access is required for voice calls. Tap Allow when prompted.',
  ar: 'مطلوب السماح باستخدام الميكروفون لإجراء المكالمة الصوتية. اضغط على سماح عند ظهور الرسالة.',
};

export const MicCheck: React.FC<MicCheckProps> = ({
  status, messages, levelPct, isTesting, lang,
  onTest, onRetry, onUseChat,
}) => {
  const color = STATUS_COLOR[status];
  const icon  = STATUS_ICON[status];
  const isRTL = lang === 'ar';

  // The message to display
  const msgText = messages
    ? messages[lang]
    : status === 'idle'
      ? PROMPT[lang]
      : null;

  return (
    <div style={{
      background: 'rgba(0,0,0,0.25)',
      border: `1px solid ${color}40`,
      borderRadius: 10,
      padding: '10px 12px',
      marginBottom: 10,
      direction: isRTL ? 'rtl' : 'ltr',
    }}>
      {/* Status row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 16 }}>{icon}</span>
        <span style={{
          fontSize: 11, fontWeight: 700, color,
          textTransform: 'uppercase', letterSpacing: '0.06em',
        }}>
          {status === 'idle'             && (lang === 'en' ? 'Mic not tested'    : 'لم يُختبر')}
          {status === 'checking'         && (lang === 'en' ? 'Checking…'         : 'جارٍ الفحص…')}
          {status === 'ready'            && (lang === 'en' ? 'Mic ready'         : 'الميكروفون جاهز')}
          {status === 'denied'           && (lang === 'en' ? 'Mic blocked'       : 'محظور')}
          {status === 'no-device'        && (lang === 'en' ? 'No mic found'      : 'لا يوجد ميكروفون')}
          {status === 'in-app-browser'   && (lang === 'en' ? 'Browser warning'   : 'تحذير المتصفح')}
        </span>
      </div>

      {/* Message text */}
      {msgText && (
        <p style={{
          margin: '0 0 8px', fontSize: 11, color: '#cbd5e1', lineHeight: 1.5,
          textAlign: isRTL ? 'right' : 'left',
        }}>
          {msgText}
        </p>
      )}

      {/* Live level meter (shown while testing) */}
      {isTesting && (
        <div style={{ marginBottom: 8 }}>
          <div style={{ fontSize: 10, color: '#94a3b8', marginBottom: 4 }}>
            {lang === 'en' ? 'Mic level' : 'مستوى الميكروفون'}
          </div>
          <div style={{
            height: 6, background: '#1e293b', borderRadius: 3, overflow: 'hidden',
          }}>
            <div style={{
              height: '100%', width: `${levelPct}%`,
              background: levelPct > 60 ? '#4ade80' : levelPct > 20 ? '#fbbf24' : '#64748b',
              transition: 'width 0.1s linear',
              borderRadius: 3,
            }}/>
          </div>
        </div>
      )}

      {/* Action buttons */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {/* Test/Retry button */}
        {(status === 'idle' || status === 'denied' || status === 'no-device') && (
          <button
            onClick={status === 'idle' ? onTest : onRetry}
            style={{
              background: '#16a34a', color: '#fff', border: 'none',
              padding: '5px 10px', borderRadius: 6, cursor: 'pointer',
              fontSize: 11, fontWeight: 600,
            }}
          >
            {status === 'idle'
              ? (lang === 'en' ? '🎙 Test Microphone' : '🎙 اختبار الميكروفون')
              : (lang === 'en' ? '↺ Retry Mic Check'  : '↺ إعادة الفحص')}
          </button>
        )}

        {/* Fallback to chat */}
        {(status === 'denied' || status === 'no-device' || status === 'in-app-browser') && (
          <button
            onClick={onUseChat}
            style={{
              background: 'rgba(255,255,255,0.08)', color: '#94a3b8',
              border: '1px solid #334155', padding: '5px 10px',
              borderRadius: 6, cursor: 'pointer', fontSize: 11,
            }}
          >
            {lang === 'en' ? '💬 Use Chat Instead' : '💬 استخدام المحادثة'}
          </button>
        )}

        {/* Test mic button (ready state — allows re-test) */}
        {status === 'ready' && !isTesting && (
          <button
            onClick={onTest}
            style={{
              background: 'rgba(74,222,128,0.1)', color: '#4ade80',
              border: '1px solid #16a34a', padding: '5px 10px',
              borderRadius: 6, cursor: 'pointer', fontSize: 11,
            }}
          >
            {lang === 'en' ? '🎙 Re-test' : '🎙 إعادة اختبار'}
          </button>
        )}
      </div>
    </div>
  );
};
