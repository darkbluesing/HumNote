// HumNote M0 spike — YIN pitch detection (pure JS prototype).
// M1에서 Rust 코어로 이식할 알고리즘의 기준 구현이다.
// 브라우저(window.HumNotePitch)와 Node(module.exports) 양쪽에서 쓴다.
(function (global) {
  'use strict';

  var DEFAULTS = {
    minFreq: 65,        // Hz (약 C2)
    maxFreq: 1000,      // Hz (약 B5)
    threshold: 0.1,     // YIN 절대 문턱값
    rmsGate: 0.01,      // 이보다 조용하면 무음으로 본다
  };

  // buffer: Float32Array (또는 일반 배열), sampleRate: Hz
  // 반환: { freq, confidence, rms } — 무음/실패 시 freq = -1
  function detectPitch(buffer, sampleRate, options) {
    var opts = Object.assign({}, DEFAULTS, options || {});
    var n = buffer.length;

    var rms = 0;
    for (var i = 0; i < n; i++) rms += buffer[i] * buffer[i];
    rms = Math.sqrt(rms / n);
    if (rms < opts.rmsGate) return { freq: -1, confidence: 0, rms: rms };

    var tauMin = Math.max(2, Math.floor(sampleRate / opts.maxFreq));
    var tauMax = Math.min(n - 1, Math.ceil(sampleRate / opts.minFreq));
    var windowSize = n - tauMax; // 차분 함수의 적분 구간
    if (windowSize < 64) return { freq: -1, confidence: 0, rms: rms };

    // 1) 차분 함수 d(tau)
    var diff = new Float32Array(tauMax + 1);
    for (var tau = tauMin; tau <= tauMax; tau++) {
      var sum = 0;
      for (var j = 0; j < windowSize; j++) {
        var delta = buffer[j] - buffer[j + tau];
        sum += delta * delta;
      }
      diff[tau] = sum;
    }

    // 2) 누적 평균 정규화 차분 함수 (CMNDF)
    var cmndf = new Float32Array(tauMax + 1);
    cmndf[0] = 1;
    var runningSum = 0;
    for (var t = 1; t <= tauMax; t++) {
      runningSum += diff[t];
      cmndf[t] = runningSum === 0 ? 1 : (diff[t] * t) / runningSum;
    }

    // 3) 문턱값 아래 첫 골짜기 찾기
    var tauEst = -1;
    for (var k = tauMin; k <= tauMax; k++) {
      if (cmndf[k] < opts.threshold) {
        while (k + 1 <= tauMax && cmndf[k + 1] < cmndf[k]) k++;
        tauEst = k;
        break;
      }
    }
    if (tauEst === -1) {
      // 문턱값을 못 넘으면 가장 낮은 골짜기를 후보로 (신뢰도는 낮게)
      var best = Infinity;
      for (var m = tauMin; m <= tauMax; m++) {
        if (cmndf[m] < best) { best = cmndf[m]; tauEst = m; }
      }
      if (best > 0.35) return { freq: -1, confidence: 1 - best, rms: rms };
    }

    // 4) 포물선 보간으로 tau 정밀화
    var betterTau = tauEst;
    if (tauEst > tauMin && tauEst < tauMax) {
      var s0 = cmndf[tauEst - 1], s1 = cmndf[tauEst], s2 = cmndf[tauEst + 1];
      var denom = s0 + s2 - 2 * s1;
      if (denom !== 0) betterTau = tauEst + (s0 - s2) / (2 * denom);
    }

    return {
      freq: sampleRate / betterTau,
      confidence: Math.max(0, Math.min(1, 1 - cmndf[tauEst])),
      rms: rms,
    };
  }

  var NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  // freq -> { midiFloat, name, cents } (cents: 가장 가까운 음과의 차이)
  function freqToNote(freq) {
    var midiFloat = 69 + 12 * Math.log2(freq / 440);
    var midi = Math.round(midiFloat);
    return {
      midiFloat: midiFloat,
      midi: midi,
      name: NOTE_NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1),
      cents: Math.round((midiFloat - midi) * 100),
    };
  }

  var api = { detectPitch: detectPitch, freqToNote: freqToNote };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.HumNotePitch = api;
})(typeof window !== 'undefined' ? window : globalThis);
