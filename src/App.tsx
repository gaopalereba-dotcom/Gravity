/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { browserLocalPersistence, onAuthStateChanged, setPersistence, signInWithPopup, signOut, type User } from 'firebase/auth';
import {
  deleteCloudTrack,
  isCloudAdminUser,
  publishTracksToCloud,
  subscribeSharedCatalogue,
  type CloudCatalogueTrack,
  type IncomingTrackPayload,
} from './catalogueSync';
import { ErrorBoundary } from './ErrorBoundary';
import { auth, googleProvider } from './firebase';

function PlayerShell() {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const cloudTracksRef = useRef<CloudCatalogueTrack[]>([]);
  const cloudMapRef = useRef<Map<string, CloudCatalogueTrack>>(new Map());
  const userRef = useRef<User | null>(null);
  const isAdminRef = useRef<boolean>(false);
  const authReadyRef = useRef<boolean>(false);
  const statusTextRef = useRef<string>('');
  const swRegRef = useRef<ServiceWorkerRegistration | null>(null);
  const deferredInstallPromptRef = useRef<(Event & {
    prompt: () => Promise<void>;
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  }) | null>(null);
  const isStandaloneRef = useRef<boolean>(false);
  const isIOSRef = useRef<boolean>(false);

  const [, setReadyTick] = useState(0);

  const postToIframe = useCallback((payload: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(payload, window.location.origin);
  }, []);

  const pushCloudState = useCallback(
    (overrideStatus?: string) => {
      if (typeof overrideStatus === 'string') {
        statusTextRef.current = overrideStatus;
      }
      const u = userRef.current;
      postToIframe({
        type: 'HNH_CLOUD_STATE',
        authReady: authReadyRef.current,
        signedIn: Boolean(u),
        isAdmin: isAdminRef.current,
        displayName: u?.displayName || u?.email || '',
        email: u?.email || '',
        syncedCount: cloudTracksRef.current.length,
        status: statusTextRef.current,
      });
    },
    [postToIframe]
  );

  const pushCloudCatalogue = useCallback(() => {
    postToIframe({
      type: 'HNH_CLOUD_CATALOGUE',
      tracks: cloudTracksRef.current,
    });
  }, [postToIframe]);

  const userAgentDataRef = useRef<{
    model?: string;
    platform?: string;
    platformVersion?: string;
    architecture?: string;
    bitness?: string;
    formFactors?: string[];
    mobile?: boolean;
  } | null>(null);

  const pushPwaState = useCallback(() => {
    postToIframe({
      type: 'HNH_PWA_INSTALL_STATE',
      isInstallable: Boolean(deferredInstallPromptRef.current),
      isInstalled: isStandaloneRef.current,
      isIOS: isIOSRef.current,
      notifPermission: typeof Notification !== 'undefined' ? Notification.permission : 'unsupported',
      swActive: Boolean(swRegRef.current),
    });
  }, [postToIframe]);

  const pushDeviceTelemetry = useCallback(() => {
    const vv = window.visualViewport;
    const uad = userAgentDataRef.current;
    const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    const hoverNone = window.matchMedia?.('(hover: none)').matches ?? false;
    const navAny = window.navigator as unknown as {
      deviceMemory?: number;
      hardwareConcurrency?: number;
      maxTouchPoints?: number;
      userAgentData?: { mobile?: boolean; platform?: string };
    };
    postToIframe({
      type: 'HNH_DEVICE_TELEMETRY',
      userAgent: window.navigator.userAgent || '',
      platform: uad?.platform || navAny.userAgentData?.platform || window.navigator.platform || '',
      platformVersion: uad?.platformVersion || '',
      model: uad?.model || '',
      architecture: uad?.architecture || '',
      bitness: uad?.bitness || '',
      formFactors: Array.isArray(uad?.formFactors) ? uad.formFactors : [],
      mobile: typeof uad?.mobile === 'boolean' ? uad.mobile : Boolean(navAny.userAgentData?.mobile),
      maxTouchPoints: Number(navAny.maxTouchPoints || 0),
      hardwareConcurrency: Number(navAny.hardwareConcurrency || 0),
      deviceMemory: Number(navAny.deviceMemory || 0),
      coarsePointer: Boolean(coarse),
      hoverNone: Boolean(hoverNone),
      screenWidth: Number(window.screen?.width || 0),
      screenHeight: Number(window.screen?.height || 0),
      availWidth: Number(window.screen?.availWidth || 0),
      availHeight: Number(window.screen?.availHeight || 0),
      viewportWidth: Math.round(document.documentElement.clientWidth || window.innerWidth),
      viewportHeight: Math.round(document.documentElement.clientHeight || window.innerHeight),
      visualViewportWidth: Math.round(vv?.width || 0),
      visualViewportHeight: Math.round(vv?.height || 0),
      devicePixelRatio: Number(window.devicePixelRatio || 1),
      orientationType: window.screen?.orientation?.type || '',
      isStandalone: Boolean(isStandaloneRef.current),
      isEmbeddedFrame: window.self !== window.top,
    });
  }, [postToIframe]);

  useEffect(() => {
    const standalone =
      window.matchMedia?.('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    isStandaloneRef.current = Boolean(standalone);
    const ua = window.navigator.userAgent.toLowerCase();
    isIOSRef.current = /iphone|ipad|ipod/.test(ua);

    const uadApi = (window.navigator as unknown as {
      userAgentData?: {
        mobile?: boolean;
        platform?: string;
        getHighEntropyValues?: (hints: string[]) => Promise<Record<string, unknown>>;
      };
    }).userAgentData;

    if (uadApi && typeof uadApi.getHighEntropyValues === 'function') {
      uadApi
        .getHighEntropyValues([
          'model',
          'platform',
          'platformVersion',
          'architecture',
          'bitness',
          'formFactors',
          'mobile',
        ])
        .then((values) => {
          userAgentDataRef.current = {
            model: typeof values.model === 'string' ? values.model.trim() : '',
            platform: typeof values.platform === 'string' ? values.platform.trim() : uadApi.platform || '',
            platformVersion: typeof values.platformVersion === 'string' ? values.platformVersion.trim() : '',
            architecture: typeof values.architecture === 'string' ? values.architecture.trim() : '',
            bitness: typeof values.bitness === 'string' ? values.bitness.trim() : '',
            formFactors: Array.isArray(values.formFactors) ? (values.formFactors as string[]) : [],
            mobile: typeof values.mobile === 'boolean' ? values.mobile : Boolean(uadApi.mobile),
          };
          pushDeviceTelemetry();
        })
        .catch(() => {});
    }

    const onBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      deferredInstallPromptRef.current = e as typeof deferredInstallPromptRef.current;
      pushPwaState();
    };
    const onAppInstalled = () => {
      isStandaloneRef.current = true;
      deferredInstallPromptRef.current = null;
      pushPwaState();
      pushDeviceTelemetry();
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('appinstalled', onAppInstalled);

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .then((reg) => {
          swRegRef.current = reg;
          pushPwaState();
        })
        .catch(() => {});
    }

    const forwardBgAction = (payload: unknown) => {
      if (!payload || typeof payload !== 'object') return;
      const msg = payload as Record<string, unknown>;
      if (msg.type === 'HNH_BG_NOTIF_ACTION' && typeof msg.action === 'string') {
        postToIframe({ type: 'HNH_BG_NOTIF_ACTION', action: msg.action });
      }
    };

    const onSwMessage = (ev: MessageEvent) => forwardBgAction(ev.data);
    navigator.serviceWorker?.addEventListener('message', onSwMessage);

    let bc: BroadcastChannel | null = null;
    if ('BroadcastChannel' in window) {
      try {
        bc = new BroadcastChannel('heatsnohit-bg-media');
        bc.onmessage = (ev) => forwardBgAction(ev.data);
      } catch {}
    }

    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onAppInstalled);
      navigator.serviceWorker?.removeEventListener('message', onSwMessage);
      try {
        bc?.close();
      } catch {}
    };
  }, [postToIframe, pushDeviceTelemetry, pushPwaState]);

  useEffect(() => {
    const syncAppHeight = () => {
      const inIframe = window.self !== window.top;
      const vv = window.visualViewport;
      const isUnzoomed = !vv || !vv.scale || Math.abs(vv.scale - 1) < 0.05;
      const layoutHeight = Math.round(document.documentElement.clientHeight || window.innerHeight);
      const height = inIframe
        ? layoutHeight
        : Math.round(isUnzoomed && vv && vv.height ? vv.height : layoutHeight);
      if (height > 0) {
        document.documentElement.style.setProperty('--app-height', `${height}px`);
      }
      pushDeviceTelemetry();
    };

    const preventGesture = (e: Event) => {
      e.preventDefault();
    };
    const preventPinchTouch = (e: TouchEvent) => {
      if (e.touches && e.touches.length > 1) {
        e.preventDefault();
      }
    };
    const preventWheelZoom = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
      }
    };
    const preventKeyZoom = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && ['+', '=', '-', '_', '0'].includes(e.key)) {
        e.preventDefault();
      }
    };

    syncAppHeight();
    window.addEventListener('resize', syncAppHeight);
    window.addEventListener('orientationchange', syncAppHeight);
    window.visualViewport?.addEventListener('resize', syncAppHeight);
    document.addEventListener('gesturestart', preventGesture, { passive: false });
    document.addEventListener('gesturechange', preventGesture, { passive: false });
    document.addEventListener('gestureend', preventGesture, { passive: false });
    document.addEventListener('touchmove', preventPinchTouch, { passive: false });
    window.addEventListener('wheel', preventWheelZoom, { passive: false });
    window.addEventListener('keydown', preventKeyZoom);

    return () => {
      window.removeEventListener('resize', syncAppHeight);
      window.removeEventListener('orientationchange', syncAppHeight);
      window.visualViewport?.removeEventListener('resize', syncAppHeight);
      document.removeEventListener('gesturestart', preventGesture);
      document.removeEventListener('gesturechange', preventGesture);
      document.removeEventListener('gestureend', preventGesture);
      document.removeEventListener('touchmove', preventPinchTouch);
      window.removeEventListener('wheel', preventWheelZoom);
      window.removeEventListener('keydown', preventKeyZoom);
    };
  }, [pushDeviceTelemetry]);

  useEffect(() => {
    let active = true;
    const unsubscribeAuth = onAuthStateChanged(auth, async (nextUser) => {
      userRef.current = nextUser;
      authReadyRef.current = true;
      let admin = false;
      if (nextUser) {
        try {
          admin = await isCloudAdminUser(nextUser);
        } catch {
          admin = false;
        }
      }
      if (!active) return;
      isAdminRef.current = admin;
      pushCloudState(
        nextUser
          ? admin
            ? 'Cloud Admin connected — releases publish automatically.'
            : 'Signed in as listener (read-only shared catalogue).'
          : 'Viewing shared catalogue.'
      );
      setReadyTick((n) => n + 1);
    });

    const unsubscribeCatalogue = subscribeSharedCatalogue(
      (tracks) => {
        if (!active) return;
        cloudTracksRef.current = tracks;
        cloudMapRef.current = new Map(tracks.map((t) => [t.id, t]));
        pushCloudCatalogue();
        pushCloudState();
      },
      (errMessage) => {
        if (!active) return;
        pushCloudState(`Cloud sync unavailable: ${errMessage}`);
      }
    );

    return () => {
      active = false;
      unsubscribeAuth();
      unsubscribeCatalogue();
    };
  }, [pushCloudCatalogue, pushCloudState]);

  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data.type !== 'string') return;

      if (data.type === 'HNH_IFRAME_READY') {
        pushCloudState();
        pushCloudCatalogue();
        pushPwaState();
        pushDeviceTelemetry();
        return;
      }

      if (data.type === 'HNH_REQUEST_DEVICE_TELEMETRY') {
        pushDeviceTelemetry();
        return;
      }

      if (data.type === 'HNH_PWA_INSTALL_PROMPT') {
        const promptEvt = deferredInstallPromptRef.current;
        if (promptEvt) {
          try {
            await promptEvt.prompt();
            const choice = await promptEvt.userChoice;
            if (choice?.outcome === 'accepted') {
              isStandaloneRef.current = true;
              deferredInstallPromptRef.current = null;
            }
          } catch {}
          pushPwaState();
        }
        return;
      }

      if (data.type === 'HNH_SW_SHOW_NOTIFICATION') {
        const isPlayingNow = Boolean(data.playing ?? data.isPlaying);
        const subtitle =
          (typeof data.artist === 'string' && data.artist.trim())
            ? data.artist
            : (typeof data.body === 'string' && data.body.trim())
              ? data.body
              : isPlayingNow
                ? 'Playing in background'
                : 'Paused';
        const payload = {
          type: 'SHOW_PLAYBACK_NOTIFICATION',
          title: typeof data.title === 'string' ? data.title : 'HeatsnoHit Audio Player',
          artist: subtitle,
          playing: isPlayingNow,
          icon: typeof data.icon === 'string' ? data.icon : '/pwa-192x192.png',
          image: typeof data.image === 'string' ? data.image : undefined,
        };
        try {
          const reg = swRegRef.current || (await navigator.serviceWorker?.ready);
          if (reg) {
            swRegRef.current = reg;
            const target = reg.active || navigator.serviceWorker?.controller;
            if (target) {
              target.postMessage(payload);
              return;
            }
            if (typeof reg.showNotification === 'function') {
              await reg.showNotification(payload.title, {
                body: `${payload.artist} • ${payload.playing ? 'Playing in background' : 'Paused'}`,
                icon: payload.icon,
                badge: '/pwa-192x192.png',
                tag: 'heatsnohit-bg-playback',
                requireInteraction: payload.playing,
                silent: true,
              });
            }
          }
        } catch {}
        return;
      }

      if (data.type === 'HNH_SW_CLOSE_NOTIFICATION') {
        try {
          const reg = swRegRef.current || (await navigator.serviceWorker?.ready);
          const target = reg?.active || navigator.serviceWorker?.controller;
          target?.postMessage({ type: 'CLOSE_PLAYBACK_NOTIFICATION' });
        } catch {}
        return;
      }

      if (data.type === 'HNH_CLOUD_SIGN_IN') {
        try {
          await setPersistence(auth, browserLocalPersistence).catch(() => {});
          await signInWithPopup(auth, googleProvider);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Google Sign-In failed.';
          pushCloudState(message);
          postToIframe({ type: 'HNH_CLOUD_PUBLISH_RESULT', ok: false, published: 0, updated: 0, skipped: 0, error: message });
        }
        return;
      }

      if (data.type === 'HNH_CLOUD_SIGN_OUT') {
        try {
          await signOut(auth);
        } catch (err) {
          pushCloudState(err instanceof Error ? err.message : 'Sign-out failed.');
        }
        return;
      }

      if (data.type === 'HNH_CLOUD_PUBLISH_TRACKS') {
        const user = userRef.current;
        if (!user || !isAdminRef.current) {
          postToIframe({
            type: 'HNH_CLOUD_PUBLISH_RESULT',
            ok: false,
            published: 0,
            updated: 0,
            skipped: 0,
            error: user
              ? 'This Google account is not authorized to publish to the shared catalogue.'
              : 'Sign in with your admin Google account to publish releases for all users.',
          });
          return;
        }
        const rawTracks = Array.isArray(data.tracks) ? (data.tracks as IncomingTrackPayload[]) : [];
        const result = await publishTracksToCloud(rawTracks, user, cloudMapRef.current);
        postToIframe({
          type: 'HNH_CLOUD_PUBLISH_RESULT',
          ...result,
          source: typeof data.source === 'string' ? data.source : 'auto',
        });
        return;
      }

      if (data.type === 'HNH_CLOUD_DELETE_TRACK') {
        if (!userRef.current || !isAdminRef.current) return;
        const trackId = typeof data.trackId === 'string' ? data.trackId : '';
        if (trackId) {
          try {
            await deleteCloudTrack(trackId);
          } catch (err) {
            pushCloudState(err instanceof Error ? err.message : 'Delete failed.');
          }
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [postToIframe, pushCloudCatalogue, pushCloudState, pushDeviceTelemetry, pushPwaState]);

  return (
    <main className="fixed inset-0 w-full h-full max-h-full overflow-hidden bg-[#0b0914]">
      <iframe
        ref={iframeRef}
        src="/assets/aistudio/Fix_and_Restore_Every_Item_in_Player_214c71a6.html"
        title="GlassKit Audio Player"
        allow="autoplay; microphone; display-capture; picture-in-picture; wake-lock"
        scrolling="no"
        onLoad={() => {
          pushCloudState();
          pushCloudCatalogue();
          pushPwaState();
          pushDeviceTelemetry();
        }}
        className="w-full h-full border-0 block bg-[#0b0914]"
      />
    </main>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <PlayerShell />
    </ErrorBoundary>
  );
}
