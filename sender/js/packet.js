/*
 * パケット形式(v1)の生成・検証。DOMに依存しない。
 * sender/js/packet.js と receiver/js/packet.js は同一内容に保つこと。
 * 端末ごとに片方のディレクトリだけを配置できるよう、意図的に複製している。
 */
(function (root) {
  'use strict';

  const VERSION = 1;
  const LIMITS = Object.freeze({
    minChunkBytes: 50,
    maxChunkBytes: 1500,
    maxChunks: 10000,
    maxTransferBytes: 5 * 1024 * 1024,
  });

  class PacketError extends Error {}

  function bytesToBase64(bytes) {
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
  }

  function base64ToBytes(text) {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
      throw new PacketError('Base64データが不正です');
    }
    return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  }

  async function sha256Hex(bytes) {
    if (!root.crypto || !root.crypto.subtle) {
      throw new Error('Web Crypto APIを利用できません。localhostまたはHTTPSで開いてください');
    }
    const digest = await root.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function serialize({ id, seq, total, sha256, bytes }) {
    return JSON.stringify({
      v: VERSION,
      id,
      seq,
      total,
      encoding: 'base64',
      compression: 'none',
      sha256,
      data: bytesToBase64(bytes),
    });
  }

  /** QRの文字列を検証してパケットに変換する。不正な場合はPacketErrorを投げる。 */
  function parse(text) {
    let p;
    try {
      p = JSON.parse(text);
    } catch {
      throw new PacketError('QR Transferのパケットではありません');
    }
    if (p === null || typeof p !== 'object' || Array.isArray(p) || !('v' in p)) {
      throw new PacketError('QR Transferのパケットではありません');
    }
    if (p.v !== VERSION) throw new PacketError('未対応のパケットバージョンです');
    if (typeof p.id !== 'string' || !/^[0-9A-Za-z_-]{1,32}$/.test(p.id)) {
      throw new PacketError('転送IDが不正です');
    }
    if (!Number.isInteger(p.total) || p.total < 1 || p.total > LIMITS.maxChunks) {
      throw new PacketError('総チャンク数が不正、または上限を超えています');
    }
    if (!Number.isInteger(p.seq) || p.seq < 1 || p.seq > p.total) {
      throw new PacketError('チャンク番号が不正です');
    }
    if (p.encoding !== 'base64') throw new PacketError('未対応の符号化方式です');
    if (p.compression !== 'none') throw new PacketError('未対応の圧縮方式です');
    if (typeof p.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(p.sha256)) {
      throw new PacketError('SHA-256の形式が不正です');
    }
    if (typeof p.data !== 'string' || p.data.length > Math.ceil(LIMITS.maxChunkBytes / 3) * 4) {
      throw new PacketError('チャンクデータが不正、または上限を超えています');
    }
    const bytes = base64ToBytes(p.data);
    if (bytes.length === 0 || bytes.length > LIMITS.maxChunkBytes) {
      throw new PacketError('チャンクのデータ長が不正です');
    }
    return {
      id: p.id,
      seq: p.seq,
      total: p.total,
      compression: p.compression,
      sha256: p.sha256,
      bytes,
    };
  }

  root.QRPacket = { VERSION, LIMITS, PacketError, sha256Hex, serialize, parse };
})(globalThis);
