/*
 * パケット形式の生成・検証。DOMに依存しない。
 * v1: テキスト / v2: ファイル(kindとnameを追加)
 * sender/js/packet.js と receiver/js/packet.js は同一内容に保つこと。
 * 端末ごとに片方のディレクトリだけを配置できるよう、意図的に複製している。
 */
(function (root) {
  'use strict';

  const TEXT_VERSION = 1;
  const FILE_VERSION = 2;
  const LIMITS = Object.freeze({
    minChunkBytes: 50,
    maxChunkBytes: 1500,
    maxChunks: 10000,
    maxTransferBytes: 5 * 1024 * 1024,
    maxNameBytes: 255,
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

  /** nameを指定するとファイル(v2)、省略するとテキスト(v1)のパケットになる。 */
  function serialize({ id, seq, total, sha256, name, bytes }) {
    const isFile = name !== undefined;
    return JSON.stringify({
      v: isFile ? FILE_VERSION : TEXT_VERSION,
      id,
      seq,
      total,
      // QRの内容をASCIIに限定するため、ファイル名もBase64にする。
      ...(isFile ? { kind: 'file', name: bytesToBase64(new TextEncoder().encode(name)) } : {}),
      encoding: 'base64',
      compression: 'none',
      sha256,
      data: bytesToBase64(bytes),
    });
  }

  function parseName(encoded) {
    if (typeof encoded !== 'string' || encoded.length > Math.ceil(LIMITS.maxNameBytes / 3) * 4) {
      throw new PacketError('ファイル名が不正、または長すぎます');
    }
    const bytes = base64ToBytes(encoded);
    try {
      const name = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (name) return name;
    } catch {
      // 下のエラーにまとめる
    }
    throw new PacketError('ファイル名が不正です');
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
    if (p.v !== TEXT_VERSION && p.v !== FILE_VERSION) {
      throw new PacketError('未対応のパケットバージョンです。受信ページを最新版にしてください');
    }
    if (p.v === FILE_VERSION && p.kind !== 'file') throw new PacketError('未対応のデータ種別です');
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
      kind: p.v === FILE_VERSION ? 'file' : 'text',
      name: p.v === FILE_VERSION ? parseName(p.name) : null,
      id: p.id,
      seq: p.seq,
      total: p.total,
      compression: p.compression,
      sha256: p.sha256,
      bytes,
    };
  }

  root.QRPacket = { LIMITS, PacketError, sha256Hex, serialize, parse };
})(globalThis);
