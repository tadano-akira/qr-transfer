/* 受信パケットの蓄積・検証・復元。DOMに依存しない。 */
(function (root) {
  'use strict';

  const { LIMITS, PacketError, parse, sha256Hex } = root.QRPacket;

  function sameBytes(a, b) {
    return a.length === b.length && a.every((value, i) => value === b[i]);
  }

  /** 受信したファイル名から、パス区切り・制御文字・表示を偽装できる文字を取り除く。 */
  function safeFileName(name) {
    const cleaned = name
      .replace(/[\p{Cc}\p{Cf}]/gu, '')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/^[.\s]+|[.\s]+$/g, '');
    return cleaned || 'received-file';
  }

  class TransferReceiver {
    #meta = null;
    #chunks = new Map();
    #byteLength = 0;

    get id() { return this.#meta ? this.#meta.id : null; }
    get kind() { return this.#meta ? this.#meta.kind : null; }
    get name() { return this.#meta ? this.#meta.name : null; }
    get total() { return this.#meta ? this.#meta.total : 0; }
    get received() { return this.#chunks.size; }
    get isComplete() { return this.#meta !== null && this.received === this.total; }

    /**
     * QRから読み取った文字列を取り込む。
     * status: added / duplicate / invalid / other-transfer / conflict
     */
    accept(text) {
      let packet;
      try {
        packet = parse(text);
      } catch (error) {
        if (error instanceof PacketError) return { status: 'invalid', reason: error.message };
        throw error;
      }

      if (this.#meta) {
        if (packet.id !== this.#meta.id) return { status: 'other-transfer', id: packet.id };
        if (['total', 'sha256', 'kind', 'name'].some((key) => packet[key] !== this.#meta[key])) {
          return { status: 'conflict', seq: packet.seq };
        }
      }

      const existing = this.#chunks.get(packet.seq);
      if (existing) {
        return { status: sameBytes(existing, packet.bytes) ? 'duplicate' : 'conflict', seq: packet.seq };
      }
      if (this.#byteLength + packet.bytes.length > LIMITS.maxTransferBytes) {
        return { status: 'invalid', reason: '受信データが上限サイズを超えています' };
      }

      if (!this.#meta) {
        this.#meta = {
          id: packet.id,
          total: packet.total,
          sha256: packet.sha256,
          kind: packet.kind,
          name: packet.name,
        };
      }
      this.#chunks.set(packet.seq, packet.bytes);
      this.#byteLength += packet.bytes.length;
      return { status: 'added', seq: packet.seq };
    }

    missing() {
      const result = [];
      for (let seq = 1; seq <= this.total; seq++) {
        if (!this.#chunks.has(seq)) result.push(seq);
      }
      return result;
    }

    /** 全チャンクを結合し、SHA-256を検証する。テキストの場合は文字列にも戻す。 */
    async restore() {
      if (!this.isComplete) throw new Error('未受信のチャンクがあります');
      const bytes = new Uint8Array(this.#byteLength);
      let offset = 0;
      for (let seq = 1; seq <= this.total; seq++) {
        const chunk = this.#chunks.get(seq);
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      if ((await sha256Hex(bytes)) !== this.#meta.sha256) {
        throw new Error('SHA-256が一致しません。データが破損しています');
      }
      const { kind, sha256 } = this.#meta;
      if (kind === 'file') {
        return { kind, bytes, sha256, name: safeFileName(this.#meta.name) };
      }
      // ignoreBOM: trueは先頭のBOMを取り除かずに残す指定。
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      return { kind, bytes, sha256, text };
    }
  }

  /** [1,2,3,7] を "1-3, 7" の形式にする。 */
  function formatRanges(numbers) {
    const ranges = [];
    for (const n of numbers) {
      const last = ranges[ranges.length - 1];
      if (last && last[1] === n - 1) last[1] = n;
      else ranges.push([n, n]);
    }
    return ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(', ');
  }

  root.QRDecoder = { TransferReceiver, formatRanges, safeFileName };
})(globalThis);
