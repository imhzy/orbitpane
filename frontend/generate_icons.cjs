const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');

const publicDir = path.join(__dirname, 'public');

async function makeFavicon(source) {
  const sizes = [16, 32, 48];
  const images = await Promise.all(sizes.map(size => sharp(source).resize(size, size).png().toBuffer()));
  const directory = Buffer.alloc(6 + 16 * images.length);
  directory.writeUInt16LE(1, 2); // ICO file
  directory.writeUInt16LE(images.length, 4);
  let offset = directory.length;
  images.forEach((image, index) => {
    const entry = 6 + 16 * index;
    directory.writeUInt8(sizes[index], entry);
    directory.writeUInt8(sizes[index], entry + 1);
    directory.writeUInt16LE(1, entry + 4); // Color planes
    directory.writeUInt16LE(32, entry + 6); // RGBA
    directory.writeUInt32LE(image.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += image.length;
  });
  return fs.writeFile(path.join(publicDir, 'favicon.ico'), Buffer.concat([directory, ...images]));
}

async function generate() {
  const [source, favicon] = await Promise.all(['icon-source.svg', 'favicon.svg'].map(name =>
    fs.readFile(path.join(publicDir, name))
  ));
  // The SVG's root color paints its rounded tile. Extend that same color to
  // every edge for platforms that apply their own corner or silhouette mask.
  const tileColor = source.toString().match(/<svg\b[^>]*\bcolor="([^"]+)"/)?.[1];
  if (!tileColor) throw new Error('icon-source.svg must declare its tile color on the root SVG');
  const icons = [
    { name: 'pwa-64x64.png', size: 64 },
    { name: 'pwa-192x192.png', size: 192 },
    { name: 'pwa-512x512.png', size: 512 },
    { name: 'apple-touch-icon-180x180.png', size: 180, opaque: true },
    { name: 'maskable-icon-512x512.png', size: 512, opaque: true },
  ];
  await Promise.all(icons.map(({ name, size, opaque }) => {
    const icon = sharp(source).resize(size, size);
    if (opaque) icon.flatten({ background: tileColor });
    return icon.png().toFile(path.join(publicDir, name));
  }));
  await makeFavicon(favicon);
}

generate().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
