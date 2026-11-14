/**
 * YouTube 播放器桥接（MAIN world）
 *
 * 内容脚本运行在隔离世界，拿不到页面里的 movie_player 对象，因此这里在页面
 * 主世界监听 window.postMessage，代为读取 / 设置字幕轨道。
 *
 * 只回传字幕需要的字段，不回传完整 playerResponse（里面有大量流地址）。
 */

'use strict';

(() => {
  const REQUEST_NS = 'hymt:player:request';
  const RESPONSE_NS = 'hymt:player:response';

  function getPlayer() {
    const player = document.getElementById('movie_player');
    return player && typeof player.getPlayerResponse === 'function' ? player : null;
  }

  function trackInfo(track) {
    if (!track) return null;
    return {
      languageCode: track.languageCode || '',
      languageName: track.languageName || '',
      kind: track.kind || '',
      vssId: track.vssId || '',
      isTranslatable: Boolean(track.isTranslatable),
      baseUrl: track.baseUrl || ''
    };
  }

  /** 从 timedtext 地址里读出视频 id，用于识别 SPA 切换后残留的旧轨道 */
  function videoIdOfTrack(track) {
    if (!track?.baseUrl) return '';
    try {
      return new URL(track.baseUrl, location.origin).searchParams.get('v') || '';
    } catch {
      return '';
    }
  }

  function isTrackOfVideo(track, videoId) {
    if (!videoId) return true;
    const trackVideoId = videoIdOfTrack(track);
    return !trackVideoId || trackVideoId === videoId;
  }

  function readState() {
    const player = getPlayer();
    if (!player) return { ok: false, error: '播放器尚未就绪' };

    const response = player.getPlayerResponse();
    const details = response?.videoDetails || {};
    const captionData = response?.captions?.playerCaptionsTracklistRenderer;
    const videoId = details.videoId || '';

    let optionTracks = [];
    try {
      optionTracks = player.getOption('captions', 'tracklist') || [];
    } catch {
      optionTracks = [];
    }

    // playerResponse 是当前视频的，优先用它；getOption 可能在 SPA 切换后还留着旧视频的轨道
    const responseTracks = Array.isArray(captionData?.captionTracks)
      ? captionData.captionTracks
      : [];
    let tracklist = responseTracks.length > 0 ? responseTracks : optionTracks;
    tracklist = Array.from(tracklist).filter((track) => isTrackOfVideo(track, videoId));

    let currentTrack = null;
    try {
      currentTrack = player.getOption('captions', 'track');
    } catch {
      currentTrack = null;
    }
    if (currentTrack && !isTrackOfVideo(currentTrack, videoId)) currentTrack = null;

    return {
      ok: true,
      videoId,
      audioLanguage: details.defaultAudioLanguage || '',
      isLive: Boolean(details.isLive),
      tracklist: tracklist.map(trackInfo).filter((track) => track && track.baseUrl),
      track: trackInfo(currentTrack),
      hasCaptions: tracklist.length > 0
    };
  }

  function setTrack(track) {
    const player = getPlayer();
    if (!player || typeof player.setOption !== 'function') {
      throw new Error('播放器尚未就绪');
    }
    if (!track || !track.languageCode) throw new Error('字幕轨道无效');

    let target = null;
    try {
      const response = player.getPlayerResponse();
      const responseTracks = response?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      const optionTracks = player.getOption('captions', 'tracklist') || [];
      const candidates = [...responseTracks, ...optionTracks];

      target =
        candidates.find(
          (item) =>
            (item.languageCode || '') === (track.languageCode || '') &&
            (item.kind || '') === (track.kind || '') &&
            (item.vssId || '') === (track.vssId || '') &&
            (!track.baseUrl || item.baseUrl === track.baseUrl)
        ) || null;
    } catch {
      target = null;
    }

    // setOption 需要页面里的原始轨道对象；找不到时退回简化对象
    player.setOption('captions', 'track', target || track);
    return { ok: true };
  }

  window.addEventListener(
    'message',
    (event) => {
      if (event.source && event.source !== window) return;
      const data = event.data;
      if (!data || data.ns !== REQUEST_NS) return;

      let result;
      try {
        if (data.type === 'state') result = readState();
        else if (data.type === 'setTrack') result = setTrack(data.track);
        else result = { ok: false, error: `未知请求：${data.type}` };
      } catch (error) {
        result = { ok: false, error: error?.message || String(error) };
      }

      window.postMessage({ ns: RESPONSE_NS, id: data.id, ...result }, '*');
    },
    false
  );
})();
