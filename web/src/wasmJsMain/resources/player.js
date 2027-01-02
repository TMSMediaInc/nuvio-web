// Plays a stream in a <video>. The Kotlin side (WebPlayerController) drives it and reads snapshots.
//
// Where a stream is played from:
//  - manifests: straight from their host with hls.js / dash.js, through the server when the host
//    refuses web pages or the add-on asks for special headers;
//  - files: the server looks inside (/relay/probe). What the browser can play comes straight from the
//    host; the rest is repackaged by the server as HLS, with every audio track and text subtitle.
(() => {
  const KEEP_ALIVE_MS = 30000;
  const load = (src) => (load[src] ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => { delete load[src]; script.remove(); reject(new Error('Could not load the player')); };
    document.head.append(script);
  }));

  // Ready before the first film, so pressing play does not wait for it.
  addEventListener('load', () => setTimeout(() => load('/vendor/hls.min.js').catch(() => {}), 4000));

  const capabilities = (() => {
    const video = document.createElement('video');
    const mse = globalThis.ManagedMediaSource || globalThis.MediaSource;
    const can = (type) => Boolean(video.canPlayType(type)) || Boolean(mse && mse.isTypeSupported(type));
    return [['hevc', 'video/mp4; codecs="hvc1.1.6.L120.B0"'], ['ac3', 'audio/mp4; codecs="ac-3"'], ['eac3', 'audio/mp4; codecs="ec-3"']]
      .filter(([, type]) => can(type)).map(([name]) => name);
  })();

  function relay(url, headers) {
    const source = new URL(url);
    if (source.origin === location.origin) return url;
    const enc = encodeURIComponent;
    const parts = ['d=' + enc(source.origin)];
    if (capabilities.length) parts.push('nuvioCaps=' + enc(capabilities.join(',')));
    for (const [name, value] of Object.entries(headers)) parts.push('h=' + enc(name + ':' + enc(value)));
    return '/relay/' + parts.join('&') + source.pathname + source.search;
  }

  // Players open one at a time per place on the page, but a new one may open before the old closes.
  let wakeLock = null;
  let keepScreenOn = false;
  let active = null;
  async function lockScreen() {
    if (!keepScreenOn || wakeLock || document.visibilityState !== 'visible' || !navigator.wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
      if (!keepScreenOn) wakeLock.release();
    } catch (e) { /* low battery: the screen may turn off */ }
  }
  document.addEventListener('visibilitychange', lockScreen);

  // iPhones only start sound during a tap, and by the time a stream is ready that tap is seconds old.
  // Calling play() on an element during a tap lifts the rule for that element, so each tap readies
  // the one the next film will use.
  const newVideo = () => {
    const video = document.createElement('video');
    video.playsInline = true;
    video.setAttribute('webkit-playsinline', '');
    return video;
  };
  let spare = newVideo();
  const onTap = () => {
    if (active) active.unmute();
    const attempt = spare.play();
    if (attempt) attempt.catch(() => {});
  };
  for (const type of ['click', 'touchend', 'keydown']) addEventListener(type, onTap, { capture: true, passive: true });

  class Player {
    constructor(withControls, onEvent, onError) {
      this.onEvent = onEvent;
      this.onError = onError;
      this.root = document.createElement('div');
      this.root.className = 'nuvio-player';
      this.video = spare;
      spare = newVideo();
      this.appMuted = false;
      this.waitingForTap = false;
      this.subtitles = document.createElement('div');
      this.subtitles.className = 'nuvio-subtitles';
      this.root.append(this.video, this.subtitles);
      this.audio = null;
      this.generation = 0;
      this.info = {};
      this.wantsPlay = false;
      this.speed = 1;
      this.volume = 1;
      this.delay = 0;
      this.external = null;
      this.subtitleIndex = -1;
      this.subtitlesVisible = true;
      this.style = {};
      this.shown = '';
      this.native = false;
      this.listen();
      if (withControls) this.openControls();
      const host = document.getElementById(withControls ? 'player-top' : 'player');
      host.hidden = false;
      host.append(this.root);
      this.host = host;
      active = this;
      this.timer = setInterval(() => this.tick(), 100);
      this.resizer = new ResizeObserver(() => this.applyStyle());
      this.resizer.observe(this.root);
    }

    openControls() {
      const frame = document.createElement('iframe');
      frame.className = 'nuvio-controls';
      frame.allow = 'fullscreen; autoplay; picture-in-picture';
      frame.title = 'Player controls';
      frame.nuvioMessage = (type, value) => this.onEvent(type, Number(value) || 0);
      frame.onload = () => {
        this.controlsReady = true;
        if (this.controls) frame.contentWindow.playerControls(JSON.parse(this.controls));
        this.updateSent = '';
        frame.contentWindow.focus();
      };
      frame.src = '/player-ui/controls.html';
      this.frame = frame;
      this.root.append(frame);
    }

    setControls(json) {
      this.controls = json;
      if (this.controlsReady) this.frame.contentWindow.playerControls(JSON.parse(json));
    }

    setBounds(x, y, width, height) {
      Object.assign(this.root.style, { left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px' });
    }

    listen() {
      const video = this.video;
      video.addEventListener('ended', () => { this.ended = true; });
      video.addEventListener('playing', () => { this.ended = false; this.started = true; this.syncAudio(true); });
      video.addEventListener('pause', () => { if (this.audio) this.audio.pause(); });
      video.addEventListener('waiting', () => { if (this.audio) this.audio.pause(); });
      video.addEventListener('seeking', () => { this.ended = false; this.syncAudio(true); });
      video.addEventListener('ratechange', () => { if (this.audio) this.audio.playbackRate = video.playbackRate; });
      video.addEventListener('loadedmetadata', () => this.applyStart());
      video.addEventListener('error', () => {
        if (this.hls || this.dash || !video.currentSrc) return;
        this.fallBack(video.error && video.error.message);
      });
      // iPhones show full screen video in their own player.
      video.addEventListener('webkitbeginfullscreen', () => { this.native = true; this.shown = null; });
      video.addEventListener('webkitendfullscreen', () => {
        this.native = false;
        this.shown = null;
        if (this.nativeTrack) this.nativeTrack.mode = 'disabled';
        // Closing it pauses the film, which the viewer did not ask for.
        setTimeout(() => { if (video.paused && this.wantsPlay && !this.ended) this.resume(); }, 300);
      });
      const elsewhere = () => this.native || document.pictureInPictureElement === video || video.webkitPresentationMode === 'picture-in-picture';
      // Pausing from the lock screen, headphones or picture-in-picture reaches the app as its own button.
      const reportPause = () => {
        if (!video.paused || !this.wantsPlay || this.ended || video.seeking || !this.started || this.switching || !elsewhere()) return;
        this.wantsPlay = false;
        this.onEvent('setPlaybackState', 0);
      };
      // In the iPhone's player a pause may only mean that it is closing.
      video.addEventListener('pause', () => { if (this.native) setTimeout(reportPause, 500); else reportPause(); });
      video.addEventListener('play', () => {
        if (!this.wantsPlay && this.started && elsewhere()) {
          this.wantsPlay = true;
          this.onEvent('setPlaybackState', 1);
        }
      });
    }

    async open(json) {
      const source = JSON.parse(json);
      this.stop();
      const generation = ++this.generation;
      this.source = source;
      this.started = false;
      this.ended = false;
      this.failed = false;
      this.triedRelay = false;
      this.triedConvert = false;
      this.recoveries = [];
      this.wantsPlay = source.play;
      this.start = { ms: source.startMs || 0, fraction: source.startFraction };
      const current = () => generation === this.generation;
      try {
        await this.route(source, current);
      } catch (error) {
        if (current()) this.fail(error && error.message);
      }
    }

    async route(source, current) {
      const needsHeaders = Object.keys(source.headers).length > 0;
      const path = new URL(source.url, location.href).pathname.toLowerCase();
      const type = (source.type || '').toLowerCase();
      const isHls = /\.m3u8?$/.test(path) || /hls|mpegurl/.test(type);
      const isDash = /\.mpd$/.test(path) || /dash/.test(type);
      const mixed = location.protocol === 'https:' && source.url.startsWith('http:');
      if (source.audioUrl) {
        this.audio = new Audio();
        this.audio.src = source.audioUrl;
        this.audio.volume = Math.min(1, this.volume);
      }
      if (isHls || isDash) {
        const direct = !needsHeaders && !mixed;
        this.kind = isDash ? 'dash' : 'hls';
        this.triedRelay = !direct;
        const url = direct ? source.url : relay(source.url, source.headers);
        return isDash ? this.playDash(url, current) : this.playHls(url, current);
      }
      this.kind = 'file';
      const relayed = relay(source.url, source.headers);
      let probe = null;
      if (relayed !== source.url && !source.audioUrl) {
        load('/vendor/hls.min.js').catch(() => {});
        const headers = { 'x-nuvio-start': this.start.ms ? String(this.start.ms / 1000) : (this.start.fraction || 0) * 100 + '%' };
        if (this.triedConvert) headers['x-nuvio-convert'] = '1';
        const response = await fetch(relayed.replace('/relay/', '/relay/probe/'), { headers }).catch(() => null);
        if (!current()) return;
        if (response && response.status === 503) throw new Error('The server is busy converting other videos. Try again in a moment.');
        if (response && response.ok) probe = await response.json();
        if (!current()) return;
      }
      this.info = probe || {};
      if (probe && probe.mode === 'playlist') {
        this.kind = 'hls';
        this.triedRelay = needsHeaders || mixed;
        return this.playHls(this.triedRelay ? relayed : source.url, current);
      }
      if (probe && probe.mode === 'hls') {
        if (!this.start.ms && this.start.fraction && probe.durationMs) this.start = { ms: probe.durationMs * this.start.fraction };
        this.session = probe.url;
        this.keepAlive = setInterval(() => fetch(probe.url, { cache: 'no-store' }).catch(() => {}), KEEP_ALIVE_MS);
        this.triedRelay = true;
        return this.playHls(probe.url, current);
      }
      this.triedRelay = needsHeaders || mixed;
      this.playFile(this.triedRelay ? relayed : source.url);
    }

    playFile(url) {
      if (this.gain && new URL(url, location.href).origin !== location.origin) url = relay(url, this.source.headers);
      this.ownMedia = new URL(url, location.href).origin === location.origin;
      this.setVolume(this.volume);
      this.video.src = url;
      this.resume();
    }

    async playHls(url, current) {
      await load('/vendor/hls.min.js');
      if (!current()) return;
      if (!Hls.isSupported()) return this.playFile(url);
      const hls = new Hls({
        startPosition: this.start.ms > 0 ? this.start.ms / 1000 : -1,
        maxBufferLength: 60,
        maxBufferSize: 120e6,
        backBufferLength: 60,
        renderTextTracksNatively: true,
        startFragPrefetch: true,
        // The server holds a request until that part of the film is ready.
        ...(this.session && { fragLoadPolicy: { default: {
          maxTimeToFirstByteMs: 50000, maxLoadTimeMs: 180000,
          timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
          errorRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
        } } }),
      });
      this.ownMedia = true;
      this.setVolume(this.volume);
      hls.subtitleDisplay = false;
      this.hls = hls;
      let recovered = 0;
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal || hls !== this.hls) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recovered < 2) { recovered += 1; return hls.recoverMediaError(); }
        this.fallBack(data.response && data.response.code ? 'The stream answered ' + data.response.code : data.details);
      });
      hls.on(Hls.Events.MANIFEST_PARSED, () => { if (this.source.audioOff) hls.audioTrack = -1; this.resume(); });
      const wantedAudio = this.restoreAudio;
      this.restoreAudio = -1;
      if (wantedAudio > 0) hls.once(Hls.Events.AUDIO_TRACKS_UPDATED, () => { hls.audioTrack = wantedAudio; });
      if (this.subtitleIndex >= 0) hls.once(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => { hls.subtitleTrack = this.subtitleIndex; });
      // hls.js turns the default track on by itself; the app decides.
      hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, (_event, data) => { if (data.id !== this.subtitleIndex) hls.subtitleTrack = this.subtitleIndex; });
      hls.loadSource(url);
      hls.attachMedia(this.video);
    }

    async playDash(url, current) {
      await load('/vendor/dash.min.js');
      if (!current()) return;
      const dash = dashjs.MediaPlayer().create();
      this.ownMedia = true;
      this.setVolume(this.volume);
      this.dash = dash;
      dash.initialize();
      if (this.source.clearKeys) {
        const b64 = (hex) => btoa(String.fromCharCode(...hex.match(/../g).map((x) => parseInt(x, 16)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const clearkeys = Object.fromEntries(this.source.clearKeys.split(',').map((pair) => pair.split(':').map((x) => b64(x.trim().replace(/-/g, '')))));
        dash.setProtectionData({ 'org.w3.clearkey': { clearkeys } });
      }
      dash.on('error', (event) => { if (dash === this.dash) this.fallBack(event.error && event.error.message); });
      dash.on('streamInitialized', () => { if (this.subtitleIndex < 0) dash.enableText(false); });
      dash.attachView(this.video);
      dash.setAutoPlay(false);
      dash.attachSource(new URL(url, location.href).href, this.start.ms > 0 ? this.start.ms / 1000 : undefined);
      this.resume();
    }

    // Plays on from the same place with a fresh connection: the source dropped out, or the server
    // let the film go while the phone was locked.
    reopen() {
      const at = this.video.currentTime * 1000;
      const resumeAt = at > 0 ? { ms: at } : this.start;
      const generation = ++this.generation;
      const current = () => generation === this.generation;
      this.restoreAudio = this.hls ? this.hls.audioTrack : -1;
      clearInterval(this.keepAlive);
      if (this.session) fetch(this.session.replace('/index.m3u8', ''), { method: 'DELETE' }).catch(() => {});
      this.session = null;
      this.started = false;
      this.detach();
      this.start = resumeAt;
      this.route(this.source, current).catch((error) => { if (current()) this.fail(error && error.message); });
    }

    // One more try through the server, which can read hosts that refuse web pages.
    fallBack(message) {
      if (this.failed) return;
      const length = this.duration();
      if (this.started && length > 0 && this.video.currentTime * 1000 > length - 15000) {
        // Some files promise a little more film than they hold.
        this.video.pause();
        this.ended = true;
        return;
      }
      if (this.triedRelay || !/^https?:/.test(this.source.url)) {
        if (this.kind === 'file' && !this.session && !this.triedConvert && this.info.mode === 'direct' && !this.info.probeFailed) {
          this.triedConvert = true;
          return this.reopen();
        }
        this.recoveries = this.recoveries.filter((time) => Date.now() - time < 120000);
        if ((this.session || this.started) && this.recoveries.length < 2) {
          this.recoveries.push(Date.now());
          return this.reopen();
        }
        return this.fail(message);
      }
      this.triedRelay = true;
      const at = this.video.currentTime * 1000;
      if (this.started && at > 0) this.start = { ms: at };
      const generation = this.generation;
      const current = () => generation === this.generation;
      const url = relay(this.source.url, this.source.headers);
      this.detach();
      if (this.kind === 'hls') this.playHls(url, current).catch((e) => this.fail(e.message));
      else if (this.kind === 'dash') this.playDash(url, current).catch((e) => this.fail(e.message));
      else this.playFile(url);
    }

    fail(message) {
      this.failed = true;
      const known = this.info.problem
        || (/^The stream answered/.test(message || '') ? 'This source stopped responding. Try another one.' : '')
        || (!message || /MEDIA_ELEMENT|DEMUXER|PIPELINE|CHUNK|supported|manifest|frag|level/i.test(message) ? 'This source cannot be played here. Try another one.' : '');
      console.warn('Playback failed:', message);
      this.onError(known || message);
    }

    applyStart() {
      const video = this.video;
      const start = this.start;
      this.start = { ms: 0 };
      const duration = video.duration;
      let at = start.ms / 1000;
      if (!at && start.fraction && Number.isFinite(duration)) at = duration * start.fraction;
      if (at > 0 && Math.abs(video.currentTime - at) > 1) video.currentTime = Number.isFinite(duration) ? Math.min(at, Math.max(0, duration - 1)) : at;
      video.playbackRate = this.speed;
    }

    resume() {
      if (!this.wantsPlay) return;
      const attempt = this.video.play();
      if (!attempt) return;
      attempt.catch((error) => {
        if (error.name !== 'NotAllowedError' || !this.wantsPlay) return;
        if (!this.video.muted) {
          // Sound needs a fresh tap: start silently and turn it on with the next one.
          this.video.muted = true;
          this.waitingForTap = true;
          this.root.classList.add('tap-for-sound');
          this.resume();
          return;
        }
        this.wantsPlay = false;
        this.onEvent('setPlaybackState', 0);
      });
    }

    unmute() {
      if (!this.waitingForTap) return;
      this.waitingForTap = false;
      this.root.classList.remove('tap-for-sound');
      this.video.muted = this.appMuted;
    }

    play() {
      this.wantsPlay = true;
      if (this.ended) this.video.currentTime = 0;
      this.ended = false;
      this.resume();
    }

    pause() {
      this.wantsPlay = false;
      this.video.pause();
    }

    seek(ms) {
      if (this.video.readyState === 0) { this.start = { ms }; return; }
      const end = this.duration();
      this.video.currentTime = Math.max(0, end > 0 ? Math.min(ms, end) : ms) / 1000;
    }

    setSpeed(speed) { this.speed = speed; this.video.playbackRate = speed; }

    // Louder than 100% goes through Web Audio. Browsers mute that route for media read directly from
    // another site, so there the volume stops at 100%.
    setVolume(level) {
      this.volume = level;
      if (level > 1 && !this.gain && this.ownMedia) {
        const context = new AudioContext();
        this.gain = context.createGain();
        context.createMediaElementSource(this.video).connect(this.gain).connect(context.destination);
      }
      if (this.gain) { this.gain.context.resume(); this.gain.gain.value = Math.max(1, level); }
      this.video.volume = Math.min(1, level);
      if (this.audio) this.audio.volume = Math.min(1, level);
    }

    setMuted(muted) { this.appMuted = muted; if (!this.waitingForTap) this.video.muted = muted; if (this.audio) this.audio.muted = muted; }

    syncAudio(force) {
      const { audio, video } = this;
      if (!audio) return;
      if (force || Math.abs(audio.currentTime - video.currentTime) > 0.25) audio.currentTime = video.currentTime;
      if (!video.paused && audio.paused) audio.play().catch(() => {});
    }

    setResizeMode(mode) {
      const video = this.video;
      video.style.objectFit = ['contain', 'cover', 'cover', 'fill'][mode] || 'contain';
    }

    duration() {
      const { duration } = this.video;
      if (Number.isFinite(duration) && duration > 0) return duration * 1000;
      return Number(this.info.durationMs) || 0;
    }

    // Tracks -------------------------------------------------------------------------------------

    audioTracks() {
      const probed = this.info.audioTracks || [];
      const track = (index, name, lang, codec, selected) => ({ index, id: String(index), label: name || '', language: lang && lang !== 'und' ? lang : '', codec: codec || '', selected, forced: false });
      if (this.hls && this.hls.audioTracks.length) {
        return this.hls.audioTracks.map((t, i) => track(i, t.name, t.lang, (probed[i] || {}).codec || t.audioCodec, i === this.hls.audioTrack));
      }
      if (this.dash) {
        let tracks = [];
        try { tracks = this.dash.getTracksFor('audio'); } catch (e) { return []; }
        const now = this.dash.getCurrentTrackFor('audio');
        return tracks.map((t, i) => track(i, (t.labels[0] || {}).text, t.lang, t.codec, now && now.index === t.index));
      }
      return probed.slice(0, 1).map((t) => track(0, t.title, t.language, t.codec, true));
    }

    subtitleTracks() {
      const probed = (this.info.subtitleTracks || []).filter((t) => t.text !== false);
      const on = this.external ? -1 : this.subtitleIndex;
      const track = (index, name, lang, codec, forced) => ({ index, id: String(index), label: name || '', language: lang && lang !== 'und' ? lang : '', codec: codec || '', selected: index === on, forced: Boolean(forced) });
      if (this.hls) return this.hls.subtitleTracks.map((t, i) => track(i, t.name, t.lang, (probed[i] || {}).codec || 'webvtt', t.forced));
      if (this.dash) {
        let tracks = [];
        try { tracks = this.dash.getTracksFor('text'); } catch (e) { return []; }
        return tracks.map((t, i) => track(i, (t.labels[0] || {}).text, t.lang, 'webvtt', (t.roles || []).some((r) => (r.value || r) === 'forced-subtitle')));
      }
      return [];
    }

    selectAudio(index) {
      if (this.hls) this.hls.audioTrack = index;
      else if (this.dash) { const track = this.dash.getTracksFor('audio')[index]; if (track) this.dash.setCurrentTrack(track); }
    }

    selectSubtitle(index) {
      this.subtitleIndex = index;
      if (index >= 0) this.external = null;
      if (this.hls) this.hls.subtitleTrack = index;
      else if (this.dash) { this.dash.enableText(index >= 0); if (index >= 0) this.dash.setTextTrack(index); }
    }

    async setExternalSubtitle(url) {
      this.selectSubtitle(-1);
      const request = (this.external = { url, cues: [] });
      try {
        const local = /^(blob|data):/.test(url);
        const response = await fetch(local ? url : '/subtitles.vtt?from=' + encodeURIComponent(url));
        if (!response.ok) throw new Error('HTTP ' + response.status);
        request.cues = parseVtt(await response.text());
      } catch (error) {
        console.warn('Subtitles could not be loaded', error);
      }
    }

    clearExternal() { this.external = null; }

    activeCues() {
      if (!this.subtitlesVisible) return [];
      const at = this.video.currentTime - this.delay / 1000;
      const cues = this.external ? this.external.cues : this.subtitleIndex >= 0 ? this.trackCues() : [];
      const out = [];
      for (let i = 0; i < cues.length; i += 1) {
        const cue = cues[i];
        const start = cue.start ?? cue.startTime;
        if (start <= at && (cue.end ?? cue.endTime) > at) out.push(cue.text);
      }
      return out;
    }

    trackCues() {
      for (const track of this.video.textTracks) {
        if (track === this.nativeTrack) continue;
        if (track.mode === 'showing') track.mode = 'hidden';
        if (track.mode === 'hidden' && track.cues && track.kind !== 'metadata') return track.cues;
      }
      return [];
    }

    setStyle(json) { this.style = JSON.parse(json); this.applyStyle(); }

    applyStyle() {
      const s = this.style;
      if (!s.size) return;
      const height = this.root.clientHeight;
      const scale = height / 720;
      const el = this.subtitles;
      // Phones held upright show a small picture; keep the text readable there.
      const size = Math.max(14, s.size * scale);
      el.style.fontSize = size + 'px';
      el.style.fontWeight = s.bold ? '700' : '500';
      el.style.bottom = s.bottom + '%';
      el.style.setProperty('--color', s.color);
      el.style.setProperty('--background', s.background);
      el.style.setProperty('--outline', s.outline > 0 ? Math.max(1, s.outline * scale * 2) + 'px ' + s.outlineColor : '0');
      el.style.setProperty('--shadow', s.shadow > 0 ? `${s.shadow * scale}px ${s.shadow * scale}px ${s.shadowBlur * scale}px ${s.shadowColor}` : 'none');
      el.style.fontFamily = s.font ? `"nuvio-${s.fontId}", sans-serif` : 'system-ui, sans-serif';
      if (s.font && this.fontId !== s.fontId) {
        this.fontId = s.fontId;
        new FontFace(`nuvio-${s.fontId}`, `url(${s.font})`).load().then((face) => document.fonts.add(face)).catch(() => {});
      }
    }

    // Every 100 ms: subtitles, separate audio, and the desktop controls' progress.
    tick() {
      const lines = this.activeCues().map((text) => clean(text, this.style.stripSdh)).filter(Boolean);
      const text = lines.join('\n');
      if (text !== this.shown) {
        this.shown = text;
        if (this.native) this.showNative(text);
        this.subtitles.replaceChildren(...lines.map((line) => {
          const p = document.createElement('p');
          const span = document.createElement('span');
          span.textContent = line;
          span.dataset.text = line;
          p.append(span);
          return p;
        }));
      }
      if (this.audio && !this.video.paused) this.syncAudio(false);
      if (!this.controlsReady) return;
      const s = this.state();
      const update = JSON.stringify({
        duration: s.durationMs / 1000, position: s.positionMs / 1000, bufferedPosition: s.bufferedMs / 1000,
        volumeLevel: this.volume, paused: !this.wantsPlay || s.isEnded, loading: s.isLoading,
        audioTracks: this.audioTracks(), subtitleTracks: this.subtitleTracks(),
      });
      if (update === this.updateSent) return;
      this.updateSent = update;
      this.frame.contentWindow.playerUpdate(JSON.parse(update));
    }

    // The iPhone's player only draws text tracks, so the line on screen is handed to it as one.
    showNative(text) {
      const track = (this.nativeTrack ??= this.video.addTextTrack('captions'));
      track.mode = 'showing';
      for (const cue of [...(track.cues || [])]) track.removeCue(cue);
      const now = this.video.currentTime;
      if (text) track.addCue(new VTTCue(Math.max(0, now - 0.1), now + 20, text));
    }

    state() {
      const video = this.video;
      let buffered = 0;
      for (let i = 0; i < video.buffered.length; i += 1) {
        if (video.buffered.start(i) <= video.currentTime + 0.5) buffered = Math.max(buffered, video.buffered.end(i));
      }
      const loading = !this.failed && !this.ended && (video.readyState < 3 || video.seeking || (this.wantsPlay && !this.started));
      return {
        isLoading: loading, isPlaying: !video.paused && !loading && !this.ended, isEnded: Boolean(this.ended),
        durationMs: Math.round(this.duration()), positionMs: Math.round(video.currentTime * 1000), bufferedMs: Math.round(buffered * 1000),
        speed: video.playbackRate, width: video.videoWidth, height: video.videoHeight,
      };
    }

    snapshot() { return JSON.stringify(this.state()); }

    mediaInfo() {
      const video = this.info.video || {};
      const level = this.hls && this.hls.levels[this.hls.currentLevel];
      const audio = (this.info.audioTracks || [])[this.hls && this.hls.audioTrack > 0 ? this.hls.audioTrack : 0] || {};
      return JSON.stringify({
        videoCodec: this.info.videoCodec || video.codec || (level && level.videoCodec) || '',
        width: this.video.videoWidth, height: this.video.videoHeight,
        bitrate: (level && level.bitrate) || 0, frameRate: (level && level.frameRate) || 0,
        audioCodec: audio.codec || this.info.audioCodec || (level && level.audioCodec) || '', channels: audio.channels || 0,
      });
    }

    detach() {
      this.switching = true;
      if (this.hls) this.hls.destroy();
      if (this.dash) this.dash.destroy();
      this.hls = this.dash = null;
      this.video.removeAttribute('src');
      this.video.load();
      this.switching = false;
    }

    stop() {
      clearInterval(this.keepAlive);
      if (this.session) fetch(this.session.replace('/index.m3u8', ''), { method: 'DELETE', keepalive: true }).catch(() => {});
      this.session = null;
      this.detach();
      if (this.audio) { this.audio.pause(); this.audio.removeAttribute('src'); this.audio = null; }
      this.info = {};
      this.external = null;
      this.subtitleIndex = -1;
    }

    close() {
      this.generation += 1;
      clearInterval(this.timer);
      this.resizer.disconnect();
      if (document.pictureInPictureElement === this.video) document.exitPictureInPicture().catch(() => {});
      this.stop();
      if (this.gain) this.gain.context.close();
      this.root.remove();
      if (!this.host.childElementCount) this.host.hidden = true;
      if (active === this) active = null;
    }
  }

  const entities = { amp: '&', lt: '<', gt: '>', nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f', quot: '"' };
  function clean(text, stripSdh) {
    let out = text.replace(/<[^>]*>/g, '').replace(/\{\\[^}]*\}/g, '').replace(/&(\w+);/g, (all, name) => entities[name] ?? all);
    if (stripSdh) out = out.replace(/\[[^\]]*\]|\([^)]*\)/g, '').replace(/^[A-Z][A-Z .'-]+:\s*/gm, '').replace(/^[-\s♪]+$/gm, '');
    return out.split('\n').map((line) => line.trim()).filter(Boolean).join('\n');
  }

  function parseVtt(text) {
    const seconds = (value) => value.trim().split(':').reduce((sum, part) => sum * 60 + parseFloat(part.replace(',', '.')), 0);
    const cues = [];
    if (/^\[Events\]/m.test(text)) {
      for (const line of text.match(/^Dialogue:.*$/gm) || []) {
        const fields = line.slice(9).split(',');
        cues.push({ start: seconds(fields[1]), end: seconds(fields[2]), text: fields.slice(9).join(',').replace(/\\N/gi, '\n').replace(/\\h/g, ' ') });
      }
      return cues;
    }
    for (const block of text.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
      const lines = block.split('\n');
      const at = lines.findIndex((line) => line.includes('-->'));
      if (at < 0) continue;
      const [start, end] = lines[at].split('-->');
      cues.push({ start: seconds(start), end: seconds(end.trim().split(/\s/)[0]), text: lines.slice(at + 1).join('\n') });
    }
    return cues;
  }

  globalThis.nuvioPlayer = {
    create: (withControls, onEvent, onError) => new Player(withControls, onEvent, onError),
    keepAwake(enabled) {
      keepScreenOn = enabled;
      if (enabled) lockScreen();
      else if (wakeLock) wakeLock.release();
    },
    canFullscreen: Boolean(document.documentElement.requestFullscreen || newVideo().webkitEnterFullscreen),
    toggleFullscreen() {
      if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
      if (document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen({ navigationUI: 'hide' })
          .then(() => screen.orientation.lock('landscape')).catch(() => {});
        return;
      }
      // iPhones only give the whole screen to a video.
      if (active && active.video.readyState > 0) active.video.webkitEnterFullscreen();
    },
    togglePip() {
      const video = active && active.video;
      if (!video) return;
      if (document.pictureInPictureElement) document.exitPictureInPicture();
      else if (video.requestPictureInPicture) video.requestPictureInPicture().catch(() => {});
      else if (video.webkitSetPresentationMode) video.webkitSetPresentationMode('picture-in-picture');
    },
    nowPlaying(title, subtitle, artwork) {
      if (!navigator.mediaSession) return;
      navigator.mediaSession.metadata = title ? new MediaMetadata({ title, artist: subtitle, artwork: artwork ? [{ src: artwork }] : [] }) : null;
      const set = (name, handler) => { try { navigator.mediaSession.setActionHandler(name, handler); } catch (e) { /* not offered here */ } };
      const event = (type, value) => () => { if (active) active.onEvent(type, value); };
      set('play', title ? event('setPlaybackState', 1) : null);
      set('pause', title ? event('setPlaybackState', 0) : null);
      set('seekbackward', title ? event('seekBack', 0) : null);
      set('seekforward', title ? event('seekForward', 0) : null);
    },
  };
})();
