/**
 * Najprostszy arkusz Excel (.xlsx, Office Open XML) bez zależności: jeden arkusz, wiersz nagłówka pogrubiony
 * i zamrożony, teksty jako inlineStr (numery kont zostają tekstem), kwoty jako liczby z formatem 0,00.
 * ZIP z kompresją deflate (zlib) i CRC-32.
 * (C) 2026 Marcin Chuć · MIT
 */
'use strict';
const zlib = require('zlib');

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** ZIP z plików { nazwa: string|Buffer } (deflate, nazwy UTF-8). */
function zip(pliki, czas = new Date()) {
  const dosCzas = ((czas.getHours() << 11) | (czas.getMinutes() << 5) | (czas.getSeconds() >> 1)) & 0xffff;
  const dosData = (((czas.getFullYear() - 1980) << 9) | ((czas.getMonth() + 1) << 5) | czas.getDate()) & 0xffff;
  const lokalne = [];
  const katalog = [];
  let przesuniecie = 0;
  for (const [nazwa, tresc] of Object.entries(pliki)) {
    const dane = Buffer.isBuffer(tresc) ? tresc : Buffer.from(tresc, 'utf8');
    const skompresowane = zlib.deflateRawSync(dane);
    const imie = Buffer.from(nazwa, 'utf8');
    const crc = crc32(dane);
    const naglowek = Buffer.alloc(30);
    naglowek.writeUInt32LE(0x04034b50, 0);
    naglowek.writeUInt16LE(20, 4);
    naglowek.writeUInt16LE(0x0800, 6);
    naglowek.writeUInt16LE(8, 8);
    naglowek.writeUInt16LE(dosCzas, 10);
    naglowek.writeUInt16LE(dosData, 12);
    naglowek.writeUInt32LE(crc, 14);
    naglowek.writeUInt32LE(skompresowane.length, 18);
    naglowek.writeUInt32LE(dane.length, 22);
    naglowek.writeUInt16LE(imie.length, 26);
    naglowek.writeUInt16LE(0, 28);
    lokalne.push(naglowek, imie, skompresowane);
    const wpis = Buffer.alloc(46);
    wpis.writeUInt32LE(0x02014b50, 0);
    wpis.writeUInt16LE(20, 4);
    wpis.writeUInt16LE(20, 6);
    wpis.writeUInt16LE(0x0800, 8);
    wpis.writeUInt16LE(8, 10);
    wpis.writeUInt16LE(dosCzas, 12);
    wpis.writeUInt16LE(dosData, 14);
    wpis.writeUInt32LE(crc, 16);
    wpis.writeUInt32LE(skompresowane.length, 20);
    wpis.writeUInt32LE(dane.length, 24);
    wpis.writeUInt16LE(imie.length, 28);
    wpis.writeUInt32LE(przesuniecie, 42);
    katalog.push(wpis, imie);
    przesuniecie += naglowek.length + imie.length + skompresowane.length;
  }
  const centralny = Buffer.concat(katalog);
  const koniec = Buffer.alloc(22);
  koniec.writeUInt32LE(0x06054b50, 0);
  const ile = Object.keys(pliki).length;
  koniec.writeUInt16LE(ile, 8);
  koniec.writeUInt16LE(ile, 10);
  koniec.writeUInt32LE(centralny.length, 12);
  koniec.writeUInt32LE(przesuniecie, 16);
  return Buffer.concat([...lokalne, centralny, koniec]);
}

const xml = (v) =>
  String(v)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const kolumna = (i) => {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

/**
 * Arkusz .xlsx.
 * @param {Array<Array<string|number|null>>} wiersze – pierwszy wiersz to nagłówek
 * @param {{ nazwa?: string, szerokosci?: number[] }} [o]
 * @returns {Buffer}
 */
function arkusz(wiersze, { nazwa = 'Arkusz1', szerokosci = [] } = {}) {
  const komorki = wiersze
    .map((w, r) => {
      const cs = w
        .map((v, c) => {
          if (v === null || v === undefined || v === '') return '';
          const ref = `${kolumna(c)}${r + 1}`;
          if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}" s="${r ? 2 : 1}"><v>${v}</v></c>`;
          return `<c r="${ref}" t="inlineStr"${r ? '' : ' s="1"'}><is><t xml:space="preserve">${xml(v)}</t></is></c>`;
        })
        .join('');
      return `<row r="${r + 1}">${cs}</row>`;
    })
    .join('');
  const kolumny = szerokosci.length
    ? `<cols>${szerokosci.map((s, i) => `<col min="${i + 1}" max="${i + 1}" width="${s}" customWidth="1"/>`).join('')}</cols>`
    : '';
  const naglowekXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  return zip({
    '[Content_Types].xml':
      `${naglowekXml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '</Types>',
    '_rels/.rels':
      `${naglowekXml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>',
    'xl/workbook.xml':
      `${naglowekXml}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      `<sheets><sheet name="${xml(String(nazwa).slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':
      `${naglowekXml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>',
    'xl/styles.xml':
      `${naglowekXml}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
      '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>',
    'xl/worksheets/sheet1.xml':
      `${naglowekXml}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
      `${kolumny}<sheetData>${komorki}</sheetData></worksheet>`,
  });
}

module.exports = { arkusz, zip, crc32 };
