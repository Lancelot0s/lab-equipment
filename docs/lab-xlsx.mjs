const maxPart = 2 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

const descendants = (node, name) => [...node.getElementsByTagNameNS('*', name)];
const first = (node, name) => node.getElementsByTagNameNS('*', name)[0];
const cachedTexts = node => descendants(node, 't').map(n => n.textContent).join('');

function workbookArchive(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const u32 = offset => view.getUint32(offset, true);
  const u16 = offset => view.getUint16(offset, true);
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 65_557)) {
    if (u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === bytes.length) break;
    end--;
  }
  if (end < 0 || end < bytes.length - 65_557 || u16(end + 4) || u16(end + 6)) throw new Error('请选择标准 .xlsx 工作簿');
  let offset = u32(end + 16);
  const count = u16(end + 10);
  if (count > 4096) throw new Error('工作簿包含过多文件');
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (offset + 46 > end || u32(offset) !== 0x02014b50) throw new Error('工作簿压缩目录损坏');
    const endName = offset + 46 + u16(offset + 28);
    const next = endName + u16(offset + 30) + u16(offset + 32);
    if (next > end) throw new Error('工作簿压缩目录损坏');
    const name = utf8.decode(bytes.subarray(offset + 46, endName));
    if (entries.has(name)) throw new Error('工作簿中存在重复文件');
    entries.set(name, { local: u32(offset + 42), compressed: u32(offset + 20), size: u32(offset + 24),
      method: u16(offset + 10), encrypted: Boolean(u16(offset + 8) & 1) });
    offset = next;
  }
  return async (name, optional = false) => {
    const entry = entries.get(name);
    if (!entry && optional) return null;
    if (!entry || entry.size > maxPart || entry.encrypted || entry.local + 30 > end || u32(entry.local) !== 0x04034b50) {
      throw new Error('工作簿内容缺失、超大或受密码保护');
    }
    const start = entry.local + 30 + u16(entry.local + 26) + u16(entry.local + 28);
    if (start + entry.compressed > end) throw new Error('工作簿文件损坏');
    const content = bytes.subarray(start, start + entry.compressed);
    let xml;
    if (entry.method === 0) {
      if (content.length !== entry.size) throw new Error('工作簿内容长度有误');
      xml = utf8.decode(content);
    } else if (entry.method === 8) {
      const reader = new Blob([content]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      const output = new Uint8Array(entry.size);
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (total + value.length > output.length) {
          await reader.cancel();
          throw new Error('工作簿内容长度有误');
        }
        output.set(value, total);
        total += value.length;
      }
      if (total !== output.length) throw new Error('工作簿内容长度有误');
      xml = utf8.decode(output);
    } else throw new Error('工作簿使用了无法读取的压缩格式');
    if (/<!DOCTYPE/i.test(xml)) throw new Error('工作簿含不支持的 XML 声明');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (first(doc, 'parsererror')) throw new Error('工作簿内容无法读取');
    return doc;
  };
}

const columns = {
  '设备名称': 'title', '采购人': 'buyer', '购买人': 'buyer', '设备数量': 'count', '数量': 'count',
  '单位': 'quantityUnit', '计量单位': 'quantityUnit', '数量单位': 'quantityUnit',
  '存放位置': 'location', '位置': 'location', '所属项目': 'project', '项目': 'project',
  '购买日期': 'purchasedOn', '采购日期': 'purchasedOn', '购买审批人': 'purchaseApprover',
  '采购经费项目': 'fundingProject', '单价': 'unitPrice', '单价(元)': 'unitPrice',
  '备注': 'note', '未注册的设备管理员': 'externalManager',
};

export async function readEquipmentSheet(file) {
  if (!file.name.toLowerCase().endsWith('.xlsx') || !file.size || file.size > 5 * 1024 * 1024) {
    throw new Error('请选择 5 MB 以内的 .xlsx 文件');
  }
  const open = workbookArchive(await file.arrayBuffer());
  const [workbook, relations, shared] = await Promise.all([
    open('xl/workbook.xml'), open('xl/_rels/workbook.xml.rels'), open('xl/sharedStrings.xml', true),
  ]);
  const sheet = descendants(workbook, 'sheet').find(n => !['hidden', 'veryHidden'].includes(n.getAttribute('state')));
  const relationId = [...(sheet?.attributes || [])].find(a => a.localName === 'id')?.value;
  const relation = descendants(relations, 'Relationship').find(n => n.getAttribute('Id') === relationId
    && n.getAttribute('Type').endsWith('/worksheet'));
  const target = relation?.getAttribute('Target');
  if (!target || relation.getAttribute('TargetMode') === 'External') throw new Error('找不到可见的工作表');
  const part = new URL(target, 'https://xlsx.invalid/xl/workbook.xml');
  if (part.origin !== 'https://xlsx.invalid' || !part.pathname.startsWith('/xl/worksheets/')) throw new Error('工作表位置无效');
  const doc = await open(part.pathname.slice(1));
  const strings = shared ? descendants(shared, 'si').map(cachedTexts) : [];
  const rawRows = descendants(doc, 'row').map(row => [Number(row.getAttribute('r')),
    [...row.children].filter(cell => cell.localName === 'c').map(cell => {
      const ref = cell.getAttribute('r')?.match(/^[A-Z]+/)?.[0] || '';
      const value = first(cell, 'v')?.textContent ?? '';
      const type = cell.getAttribute('t');
      return [ref, (type === 's' ? strings[Number(value)] ?? '' : type === 'inlineStr' ? cachedTexts(cell) : value).trim()];
    })]).filter(([, cells]) => cells.some(([, value]) => value));
  const [, headings] = rawRows.shift() || [0, []];
  const fields = new Map(headings.map(([column, value]) => [column, columns[value.normalize('NFKC')]]).filter(([, name]) => name));
  if (new Set(fields.values()).size !== fields.size) throw new Error('表头包含重复字段');
  if (['title', 'buyer', 'count', 'location', 'project'].some(key => ![...fields.values()].includes(key))) {
    throw new Error('首个可见工作表需要设备名称、采购人、数量、存放位置、所属项目五列');
  }
  if (rawRows.length > 100) throw new Error('每批最多导入 100 行，请分批上传');
  const date1904 = ['1', 'true'].includes(first(workbook, 'workbookPr')?.getAttribute('date1904'));
  const rows = rawRows.map(([line, cells]) => {
    const entry = { line };
    for (const [column, value] of cells) {
      const key = fields.get(column);
      if (!key) continue;
      entry[key] = value;
      if (key === 'purchasedOn' && /^\d{1,6}$/.test(value)) {
        const day = Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : Number(value) < 60 ? 31 : 30);
        entry[key] = new Date(day + Number(value) * 86_400_000).toISOString().slice(0, 10);
      } else if (key === 'purchasedOn' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
        entry[key] = value.slice(0, 10);
      }
    }
    return entry;
  });
  return { sheet: sheet.getAttribute('name'), rows };
}
