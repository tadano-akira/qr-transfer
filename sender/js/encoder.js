/* テキストの分割・パケット化とQRコード生成。DOMに依存しない。 */
(function (root) {
  'use strict';

  const { LIMITS, serialize, sha256Hex } = root.QRPacket;

  function createTransferId() {
    const bytes = root.crypto.getRandomValues(new Uint8Array(4));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  }

  async function createTransfer(text, chunkBytes) {
    if (
      !Number.isInteger(chunkBytes) ||
      chunkBytes < LIMITS.minChunkBytes ||
      chunkBytes > LIMITS.maxChunkBytes
    ) {
      throw new Error(
        `チャンクサイズは${LIMITS.minChunkBytes}〜${LIMITS.maxChunkBytes}の整数で指定してください`,
      );
    }
    // 不正なサロゲートはTextEncoderがU+FFFDに置換するため、黙って内容が変わるのを防ぐ。
    if (/\p{Surrogate}/u.test(text)) {
      throw new Error('UTF-8に変換できない文字(不正なサロゲート)が含まれています');
    }
    const bytes = new TextEncoder().encode(text);
    if (bytes.length === 0) throw new Error('送信するテキストを入力してください');
    if (bytes.length > LIMITS.maxTransferBytes) {
      throw new Error(`データが上限(${LIMITS.maxTransferBytes / 1024 / 1024}MB)を超えています`);
    }
    const total = Math.ceil(bytes.length / chunkBytes);
    if (total > LIMITS.maxChunks) {
      throw new Error(
        `チャンク数が上限(${LIMITS.maxChunks})を超えます。チャンクサイズを大きくしてください`,
      );
    }

    const id = createTransferId();
    const sha256 = await sha256Hex(bytes);
    const packets = Array.from({ length: total }, (_, i) =>
      serialize({
        id,
        seq: i + 1,
        total,
        sha256,
        bytes: bytes.subarray(i * chunkBytes, (i + 1) * chunkBytes),
      }),
    );
    return { id, sha256, total, byteLength: bytes.length, packets };
  }

  /** QRコードを生成する。バージョンは容量に応じて自動選択される。 */
  function createQr(packet, errorCorrection) {
    const qr = root.qrcode(0, errorCorrection);
    qr.addData(packet, 'Byte');
    try {
      qr.make();
    } catch {
      throw new Error(
        'QRコードの容量を超えました。チャンクサイズを小さくするか、誤り訂正レベルを下げてください',
      );
    }
    return qr;
  }

  /** 最も長いパケットがQRコードに収まることを確認する。 */
  function assertFits(transfer, errorCorrection) {
    const longest = transfer.packets.reduce((a, b) => (b.length > a.length ? b : a));
    createQr(longest, errorCorrection);
  }

  root.QREncoder = { createTransfer, createQr, assertFits };
})(globalThis);
