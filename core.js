// HumNote M1 core — 허밍 PCM → 노트 분리 → 퀀타이즈 → MIDI/WAV.
// 브라우저(window.HumNoteCore)와 Node(module.exports) 양쪽에서 쓴다.
// Rust/WASM 이식 시 이 파일이 기준 구현이다. pitch.js(YIN)에 의존한다.
(function (global) {
  'use strict';
  var Pitch = (typeof module !== 'undefined' && module.exports)
    ? require('./pitch.js')
    : global.HumNotePitch;

  var NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  var MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11];
  var MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10]; // 자연단음계

  function median(arr) {
    if (!arr.length) return 0;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    return s[Math.floor(s.length / 2)];
  }

  // PCM 전체를 프레임 단위로 피치 검출한다.
  // 반환: [{t(초), midiFloat|null, rms, confidence}]
  function pitchTrack(pcm, sampleRate, options) {
    var opts = Object.assign({ hop: 1024, window: 2048 }, options || {});
    var frames = [];
    var buf = new Float32Array(opts.window);
    for (var start = 0; start + opts.window <= pcm.length; start += opts.hop) {
      buf.set(pcm.subarray(start, start + opts.window));
      var r = Pitch.detectPitch(buf, sampleRate, { rmsGate: 0.0035 });
      var midiFloat = null;
      if (r.freq > 0 && r.confidence > 0.45) {
        midiFloat = 69 + 12 * Math.log2(r.freq / 440);
      }
      frames.push({
        t: start / sampleRate,
        midiFloat: midiFloat,
        rms: r.rms,
        confidence: r.confidence,
      });
    }
    // 적응형 노이즈 플로어: 조용한 구간 RMS 분포로 문턱을 정한다
    var rmsSorted = frames.map(function (f) { return f.rms; }).sort(function (a, b) { return a - b; });
    var floor = rmsSorted[Math.floor(rmsSorted.length * 0.2)] || 0;
    var gate = Math.min(0.02, Math.max(0.005, floor * 2.5));
    frames.forEach(function (f) { if (f.rms < gate) f.midiFloat = null; });

    // 짧은 끊김(3프레임 이하)은 앞뒤 음정으로 메운다 — 숨·자음 구간 보정
    var i = 0;
    while (i < frames.length) {
      if (frames[i].midiFloat !== null) { i++; continue; }
      var j = i;
      while (j < frames.length && frames[j].midiFloat === null) j++;
      if (i > 0 && j < frames.length && j - i <= 3) {
        var a = frames[i - 1].midiFloat, b = frames[j].midiFloat;
        for (var k = i; k < j; k++) {
          frames[k].midiFloat = a + (b - a) * ((k - i + 1) / (j - i + 1));
        }
      }
      i = j;
    }
    return frames;
  }

  function scalePitchClasses(keyPc, mode) {
    var scale = mode === 'minor' ? MINOR_SCALE : MAJOR_SCALE;
    return scale.map(function (d) { return (keyPc + d) % 12; });
  }

  function snapToScale(midi, keyPc, mode) {
    var pcs = scalePitchClasses(keyPc, mode);
    if (pcs.indexOf(((midi % 12) + 12) % 12) !== -1) return midi;
    // 가장 가까운 스케일 음으로 (동률이면 아래쪽)
    for (var d = 1; d <= 6; d++) {
      if (pcs.indexOf((((midi - d) % 12) + 12) % 12) !== -1) return midi - d;
      if (pcs.indexOf((((midi + d) % 12) + 12) % 12) !== -1) return midi + d;
    }
    return midi;
  }

  // 피치 프레임 → 노트 목록 [{start(초), end(초), midi, velocity}]
  function segmentNotes(frames, options) {
    var opts = Object.assign({
      keyPc: 0, mode: 'major', snap: true,
      minNoteSec: 0.07,       // 이보다 짧은 노트는 후처리에서 병합/제거
      changeSemitones: 0.65,  // 이만큼 벗어나면 새 노트 후보
      restGapSec: 0.12,       // 이만큼 조용하면 노트 종료
    }, options || {});
    if (!frames.length) return [];
    var hopSec = frames.length > 1 ? frames[1].t - frames[0].t : 0.021;

    // 중앙값 필터 (유성 프레임만, 창 5)
    var smoothed = frames.map(function (f, i) {
      if (f.midiFloat === null) return null;
      var vals = [];
      for (var k = Math.max(0, i - 2); k <= Math.min(frames.length - 1, i + 2); k++) {
        if (frames[k].midiFloat !== null) vals.push(frames[k].midiFloat);
      }
      return median(vals);
    });

    var notes = [];
    var cur = null; // {startT, values:[], rmsValues:[], lastVoicedT}
    var pending = null; // {values:[], startT}
    var silenceStart = null;
    var dipStart = null; // 같은 음 반복 감지용 음량 딥 시작

    function closeNote(endT) {
      if (!cur) return;
      var dur = endT - cur.startT;
      if (dur >= opts.minNoteSec && cur.values.length) {
        var midi = Math.round(median(cur.values));
        if (opts.snap) midi = snapToScale(midi, opts.keyPc, opts.mode);
        var vel = Math.round(Math.max(40, Math.min(120, median(cur.rmsValues) * 220)));
        notes.push({ start: cur.startT, end: endT, midi: midi, velocity: vel });
      }
      cur = null; pending = null;
    }

    for (var i = 0; i < frames.length; i++) {
      var f = frames[i], m = smoothed[i];
      if (m === null) {
        if (cur) {
          if (silenceStart === null) silenceStart = f.t;
          if (f.t - silenceStart >= opts.restGapSec) {
            closeNote(silenceStart);
            silenceStart = null;
          }
        }
        pending = null;
        continue;
      }
      silenceStart = null;
      // 같은 음 반복: 음량이 확 줄었다가 다시 차오르면 새 노트로 분리
      if (cur && f.t - cur.startT > 0.18 && cur.rmsValues.length > 6) {
        var medRms = median(cur.rmsValues);
        if (dipStart === null && f.rms < medRms * 0.35) dipStart = f.t;
        else if (dipStart !== null && f.rms > medRms * 0.75) {
          var splitT = dipStart + hopSec;
          closeNote(splitT);
          cur = { startT: splitT, values: [m], rmsValues: [f.rms], lastVoicedT: f.t };
          dipStart = null;
          continue;
        } else if (dipStart !== null && f.t - dipStart > 0.25) dipStart = null;
      }
      if (!cur) {
        cur = { startT: f.t, values: [m], rmsValues: [f.rms], lastVoicedT: f.t };
        continue;
      }
      var curMedian = median(cur.values);
      if (Math.abs(m - curMedian) <= opts.changeSemitones) {
        cur.values.push(m); cur.rmsValues.push(f.rms); cur.lastVoicedT = f.t;
        pending = null;
      } else {
        if (!pending) pending = { values: [m], rmsValues: [f.rms], startT: f.t };
        else { pending.values.push(m); pending.rmsValues.push(f.rms); }
        var jump = Math.abs(median(pending.values) - curMedian);
        var need = jump > 2 ? 2 : 4; // 큰 도약은 빨리, 작은 변화는 신중히 확정
        if (pending.values.length >= need) {
          var pStart = pending.startT;
          var pVals = pending.values, pRms = pending.rmsValues;
          closeNote(pStart);
          cur = { startT: pStart, values: pVals, rmsValues: pRms, lastVoicedT: f.t };
        }
      }
    }
    if (cur) closeNote(cur.lastVoicedT + hopSec);

    // 짧은 스퓨리어스 노트 제거: 양옆이 같은 음이면 합치고, 아니면 버린다
    notes = notes.filter(function (n, idx) {
      if (n.end - n.start >= 0.09) return true;
      var prev = notes[idx - 1], next = notes[idx + 1];
      if (prev && next && prev.midi === next.midi) { prev.end = next.end; next._drop = true; }
      return false;
    }).filter(function (n) { return !n._drop; });

    // 같은 음 반복을 살리기 위해 사후 병합은 하지 않는다.
    // (짧은 끊김은 pitchTrack의 갭 메우기와 restGapSec이 이미 흡수한다)
    return notes;
  }

  // 초 단위 노트 → 박자 단위 + 퀀타이즈
  // grid: 박자 단위 그리드 (1=4분, 0.5=8분, 0.25=16분, 1/3=셋잇단)
  // strength: 0~1
  function quantizeNotes(notes, bpm, grid, strength) {
    var secPerBeat = 60 / bpm;
    return notes.map(function (n) {
      var startBeat = n.start / secPerBeat;
      var endBeat = n.end / secPerBeat;
      var qStart = Math.round(startBeat / grid) * grid;
      var newStart = startBeat + (qStart - startBeat) * strength;
      var dur = Math.max(grid / 2, endBeat - startBeat);
      return {
        startBeat: Math.max(0, newStart),
        endBeat: Math.max(0, newStart) + dur,
        midi: n.midi,
        velocity: n.velocity,
      };
    }).sort(function (a, b) { return a.startBeat - b.startBeat; });
  }

  // 마디별 다이아토닉 코드 제안. 반환: [{bar, rootPc, quality:'maj'|'min'|'dim', name, score}]
  function suggestChords(notes, keyPc, mode, beatsPerBar, barCount) {
    var scale = mode === 'minor' ? MINOR_SCALE : MAJOR_SCALE;
    var qualities = mode === 'minor'
      ? ['min', 'dim', 'maj', 'min', 'min', 'maj', 'maj']
      : ['maj', 'min', 'min', 'maj', 'maj', 'min', 'dim'];
    var result = [];
    for (var bar = 0; bar < barCount; bar++) {
      var barStart = bar * beatsPerBar, barEnd = barStart + beatsPerBar;
      var best = null;
      for (var deg = 0; deg < 7; deg++) {
        var rootPc = (keyPc + scale[deg]) % 12;
        var third = qualities[deg] === 'maj' ? 4 : 3;
        var fifth = qualities[deg] === 'dim' ? 6 : 7;
        var chordPcs = [rootPc, (rootPc + third) % 12, (rootPc + fifth) % 12];
        var score = 0;
        notes.forEach(function (n) {
          var overlap = Math.min(n.endBeat, barEnd) - Math.max(n.startBeat, barStart);
          if (overlap <= 0) return;
          var pc = ((n.midi % 12) + 12) % 12;
          if (pc === rootPc) score += overlap * 1.2;
          else if (chordPcs.indexOf(pc) !== -1) score += overlap;
          else score -= overlap * 0.6;
        });
        // 토닉/도미넌트에 약한 가중치 (빈 마디 기본값 안정화)
        if (deg === 0) score += 0.15;
        if (deg === 4) score += 0.08;
        if (!best || score > best.score) {
          best = {
            bar: bar, rootPc: rootPc, quality: qualities[deg], score: score,
            name: NOTE_NAMES[rootPc] + (qualities[deg] === 'min' ? 'm' : qualities[deg] === 'dim' ? 'dim' : ''),
          };
        }
      }
      result.push(best);
    }
    return result;
  }

  function vlq(value) {
    var bytes = [value & 0x7f];
    value >>= 7;
    while (value > 0) { bytes.unshift((value & 0x7f) | 0x80); value >>= 7; }
    return bytes;
  }

  // MIDI 파일 생성 (Format 0, PPQ 480, program_change 없음)
  function writeMidi(notes, bpm, beatsPerBar) {
    var PPQ = 480;
    var events = []; // {tick, bytes}
    var usPerBeat = Math.round(60000000 / bpm);
    events.push({ tick: 0, bytes: [0xff, 0x51, 0x03, (usPerBeat >> 16) & 0xff, (usPerBeat >> 8) & 0xff, usPerBeat & 0xff] });
    var denomPow = Math.round(Math.log2(beatsPerBar === 6 ? 8 : 4));
    events.push({ tick: 0, bytes: [0xff, 0x58, 0x04, beatsPerBar, denomPow, 24, 8] });
    notes.forEach(function (n) {
      var onTick = Math.round(n.startBeat * PPQ);
      var offTick = Math.max(onTick + 30, Math.round(n.endBeat * PPQ));
      events.push({ tick: onTick, bytes: [0x90, n.midi, n.velocity] });
      events.push({ tick: offTick, bytes: [0x80, n.midi, 0] });
    });
    events.sort(function (a, b) { return a.tick - b.tick || a.bytes[0] - b.bytes[0]; });
    var track = [];
    var lastTick = 0;
    events.forEach(function (e) {
      track.push.apply(track, vlq(e.tick - lastTick));
      track.push.apply(track, e.bytes);
      lastTick = e.tick;
    });
    track.push.apply(track, [0x00, 0xff, 0x2f, 0x00]);
    var header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, (PPQ >> 8) & 0xff, PPQ & 0xff];
    var trackHeader = [0x4d, 0x54, 0x72, 0x6b,
      (track.length >> 24) & 0xff, (track.length >> 16) & 0xff,
      (track.length >> 8) & 0xff, track.length & 0xff];
    return new Uint8Array(header.concat(trackHeader, track));
  }

  // 피아노풍 합성음 한 음을 버퍼에 더한다
  function addTone(buf, sampleRate, startSec, durSec, midi, gain) {
    var freq = 440 * Math.pow(2, (midi - 69) / 12);
    var start = Math.floor(startSec * sampleRate);
    var len = Math.floor(durSec * sampleRate);
    var harmonics = [1, 0.55, 0.28, 0.14, 0.06];
    for (var i = 0; i < len && start + i < buf.length; i++) {
      var t = i / sampleRate;
      var env = Math.min(1, t / 0.005) * Math.exp(-2.2 * t / Math.max(durSec, 0.3));
      var v = 0;
      for (var h = 0; h < harmonics.length; h++) {
        v += harmonics[h] * Math.sin(2 * Math.PI * freq * (h + 1) * t);
      }
      buf[start + i] += gain * env * v;
    }
  }

  function encodeWav(samples, sampleRate) {
    var bytes = new Uint8Array(44 + samples.length * 2);
    var view = new DataView(bytes.buffer);
    function writeStr(off, s) { for (var i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); }
    writeStr(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true);
    writeStr(8, 'WAVE'); writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    writeStr(36, 'data'); view.setUint32(40, samples.length * 2, true);
    for (var i = 0; i < samples.length; i++) {
      var v = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(44 + i * 2, Math.round(v * 32767), true);
    }
    return bytes;
  }

  // 멜로디 WAV (chords가 있으면 코드 반주 합본 = 가이드 WAV)
  function renderWav(notes, bpm, options) {
    var opts = Object.assign({ sampleRate: 44100, chords: null, beatsPerBar: 4, tailSec: 0.6 }, options || {});
    var secPerBeat = 60 / bpm;
    var totalBeats = notes.reduce(function (m, n) { return Math.max(m, n.endBeat); }, 0);
    if (opts.chords) totalBeats = Math.max(totalBeats, opts.chords.length * opts.beatsPerBar);
    var totalSec = totalBeats * secPerBeat + opts.tailSec;
    var buf = new Float32Array(Math.ceil(totalSec * opts.sampleRate));
    if (opts.chords) {
      opts.chords.forEach(function (c) {
        var rootMidi = 48 + c.rootPc; // C3 기준
        var third = c.quality === 'maj' ? 4 : 3;
        var fifth = c.quality === 'dim' ? 6 : 7;
        [0, third, fifth].forEach(function (iv) {
          addTone(buf, opts.sampleRate, c.bar * opts.beatsPerBar * secPerBeat,
            opts.beatsPerBar * secPerBeat, rootMidi + iv, 0.10);
        });
      });
    }
    notes.forEach(function (n) {
      addTone(buf, opts.sampleRate, n.startBeat * secPerBeat,
        (n.endBeat - n.startBeat) * secPerBeat + 0.15, n.midi, 0.22 * (n.velocity / 100));
    });
    // 피크 정규화 (클리핑 방지)
    var peak = 0;
    for (var i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
    if (peak > 0.95) { var g = 0.95 / peak; for (var j = 0; j < buf.length; j++) buf[j] *= g; }
    return encodeWav(buf, opts.sampleRate);
  }

  var api = {
    pitchTrack: pitchTrack,
    segmentNotes: segmentNotes,
    quantizeNotes: quantizeNotes,
    suggestChords: suggestChords,
    snapToScale: snapToScale,
    writeMidi: writeMidi,
    renderWav: renderWav,
    NOTE_NAMES: NOTE_NAMES,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.HumNoteCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
