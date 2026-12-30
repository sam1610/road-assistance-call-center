/**
 * useMicrophoneCheck
 *
 * Performs a pre-call microphone permission check before Amazon Connect
 * WebRTC starts. Critically, it releases the test stream immediately after
 * verification so the microphone is NOT held when Connect tries to acquire it
 * (required on iOS Safari — only one audio session at a time).
 *
 * Status flow:
 *   idle → checking → ready | denied | no-device | in-app-browser
 */

import { useState, useCallback, useRef } from 'react';

export type MicStatus =
  | 'idle'
  | 'checking'
  | 'ready'
  | 'denied'
  | 'no-device'
  | 'in-app-browser';

export interface MicMessages {
  en: string;
  ar: string;
}

const MESSAGES: Record<Exclude<MicStatus, 'idle' | 'checking'>, MicMessages> = {
  ready: {
    en: 'Microphone is active and ready for your call.',
    ar: 'الميكروفون يعمل وجاهز للمكالمة.',
  },
  denied: {
    en: 'Microphone is blocked. Please enable Microphone access in your browser site settings (Safari/Chrome) and reload the page, or use Live Chat instead.',
    ar: 'الميكروفون محظور. يرجى تفعيل إذن الميكروفون من إعدادات المتصفح (Safari أو Chrome) وإعادة تحميل الصفحة، أو استخدام المحادثة النصية.',
  },
  'no-device': {
    en: 'No active microphone detected. Check your headset/Bluetooth connection and try again.',
    ar: 'لم يتم العثور على ميكروفون نشط. تأكد من السماعة أو البلوتوث وحاول مرة أخرى.',
  },
  'in-app-browser': {
    en: 'Voice calls may not work inside this app\'s browser. Please open this page in Safari or Chrome.',
    ar: 'قد لا تعمل المكالمات الصوتية داخل متصفح هذا التطبيق. يرجى فتح الصفحة في Safari أو Chrome.',
  },
};

/** Detect in-app browsers that block getUserMedia */
export function detectInAppBrowser(): boolean {
  const ua = navigator.userAgent || '';
  return /\bFBAN\b|\bFBSS\b|\bFBAV\b|FBAN\/Messenger|Instagram|Snapchat|TelegramBot|WhatsApp|LinkedInApp/i.test(ua);
}

export interface UseMicrophoneCheckReturn {
  micStatus: MicStatus;
  micMessages: MicMessages | null;
  levelPct: number;        // 0-100 live level while testing
  isTesting: boolean;      // true while level meter runs
  checkMic: () => Promise<boolean>;
  testMic: () => Promise<void>;
  resetMic: () => void;
}

export function useMicrophoneCheck(): UseMicrophoneCheckReturn {
  const [micStatus, setMicStatus]   = useState<MicStatus>('idle');
  const [levelPct, setLevelPct]     = useState(0);
  const [isTesting, setIsTesting]   = useState(false);
  const animRef                     = useRef<number>(0);

  const micMessages: MicMessages | null =
    micStatus !== 'idle' && micStatus !== 'checking'
      ? MESSAGES[micStatus]
      : null;

  const resetMic = useCallback(() => {
    setMicStatus('idle');
    setLevelPct(0);
    setIsTesting(false);
    cancelAnimationFrame(animRef.current);
  }, []);

  /**
   * Core check: request mic, verify at least one live track, then
   * IMMEDIATELY release the stream so Connect can acquire it.
   * Returns true if mic is ready.
   */
  const checkMic = useCallback(async (): Promise<boolean> => {
    // 1. Detect in-app browsers
    if (detectInAppBrowser()) {
      setMicStatus('in-app-browser');
      return false;
    }

    // 2. Check API availability (insecure context / very old browser)
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicStatus('no-device');
      return false;
    }

    setMicStatus('checking');

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });

      // 3. Verify at least one active audio track
      const tracks = stream.getAudioTracks();
      const hasLive = tracks.some(t => t.readyState === 'live' && !t.muted);

      // CRITICAL: release stream immediately — do NOT hold it
      stream.getTracks().forEach(t => t.stop());

      if (!hasLive) {
        setMicStatus('no-device');
        return false;
      }

      setMicStatus('ready');
      return true;

    } catch (err: any) {
      const name: string = err?.name ?? '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setMicStatus('denied');
      } else if (name === 'NotFoundError' || name === 'NotReadableError' || name === 'OverconstrainedError') {
        setMicStatus('no-device');
      } else {
        setMicStatus('no-device');
      }
      return false;
    }
  }, []);

  /**
   * Quick 4-second live level meter test.
   * Acquires mic → shows level → stops stream after 4s.
   * Uses Web Audio AnalyserNode to compute RMS amplitude.
   */
  const testMic = useCallback(async (): Promise<void> => {
    if (isTesting) return;

    if (detectInAppBrowser()) {
      setMicStatus('in-app-browser');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicStatus('no-device');
      return;
    }

    setIsTesting(true);
    setMicStatus('checking');

    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;

    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      const tracks = stream.getAudioTracks();
      if (!tracks.some(t => t.readyState === 'live')) {
        throw Object.assign(new Error('No live track'), { name: 'NotFoundError' });
      }

      setMicStatus('ready');

      // Web Audio level meter
      ctx = new AudioContext();
      const source   = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const buf = new Uint8Array(analyser.frequencyBinCount);

      let elapsed = 0;
      let last    = performance.now();

      const tick = () => {
        const now  = performance.now();
        elapsed   += now - last;
        last       = now;

        analyser.getByteFrequencyData(buf);
        const rms = Math.sqrt(buf.reduce((s, v) => s + v * v, 0) / buf.length);
        setLevelPct(Math.min(100, Math.round((rms / 128) * 100)));

        if (elapsed < 4000) {
          animRef.current = requestAnimationFrame(tick);
        } else {
          // CRITICAL: release stream so Connect can acquire mic
          stream!.getTracks().forEach(t => t.stop());
          ctx!.close().catch(() => {});
          setLevelPct(0);
          setIsTesting(false);
        }
      };
      animRef.current = requestAnimationFrame(tick);

    } catch (err: any) {
      stream?.getTracks().forEach(t => t.stop());
      ctx?.close().catch(() => {});
      setLevelPct(0);
      setIsTesting(false);
      const name: string = err?.name ?? '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setMicStatus('denied');
      } else {
        setMicStatus('no-device');
      }
    }
  }, [isTesting]);

  return { micStatus, micMessages, levelPct, isTesting, checkMic, testMic, resetMic };
}
