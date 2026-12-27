/* QR解析用のWeb Worker。解析中も画面と映像が固まらないよう、別スレッドで処理する。 */
importScripts('lib/jsQR.js');

self.onmessage = ({ data: { id, image } }) => {
  const code = self.jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' });
  self.postMessage({ id, text: code ? code.data : '' });
};

self.postMessage({ ready: true });
