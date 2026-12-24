import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { isHeic } from "../../shared/media";

type Box = { type: string; body: Buffer };

function boxes(data: Buffer) {
  const found: Box[] = [];
  for (let at = 0; at + 8 <= data.length;) {
    const short = data.readUInt32BE(at);
    const header = short === 1 ? 16 : 8;
    const size =
      short === 1
        ? Number(data.readBigUInt64BE(at + 8))
        : short || data.length - at;
    if (size < header || at + size > data.length)
      throw new RangeError("A box runs past the end of the photo.");
    found.push({
      type: data.toString("latin1", at + 4, at + 8),
      body: data.subarray(at + header, at + size),
    });
    at += size;
  }
  return found;
}

function box(list: Box[], type: string) {
  const found = list.find((item) => item.type === type);
  if (!found) throw new RangeError(`The photo has no ${type} box.`);
  return found.body;
}

/** Reads big-endian numbers one after another. */
function reader(data: Buffer, at = 0) {
  return (bytes: number) => {
    if (!bytes) return 0;
    if (bytes === 8) {
      at += 8;
      return Number(data.readBigUInt64BE(at - 8));
    }
    at += bytes;
    return data.readUIntBE(at - bytes, bytes);
  };
}

/** Each item's bytes, from the file or from the metadata's own data box. */
function itemData(file: Buffer, meta: Box[]) {
  const iloc = box(meta, "iloc");
  const version = iloc[0]!;
  const read = reader(iloc, 4);
  const sizes = read(2);
  const [offsetSize, lengthSize, baseSize, indexSize] = [
    sizes >> 12,
    (sizes >> 8) & 15,
    (sizes >> 4) & 15,
    version ? sizes & 15 : 0,
  ];
  const items = new Map<number, Buffer>();
  for (let left = read(version < 2 ? 2 : 4); left > 0; left--) {
    const id = read(version < 2 ? 2 : 4);
    const inside = version > 0 && (read(2) & 15) === 1;
    read(2);
    const base = read(baseSize);
    const source = inside ? box(meta, "idat") : file;
    const extents: Buffer[] = [];
    for (let more = read(2); more > 0; more--) {
      read(indexSize);
      const start = base + read(offsetSize);
      const end = start + read(lengthSize);
      if (end > source.length) throw new RangeError("The photo is cut short.");
      extents.push(source.subarray(start, end));
    }
    items.set(id, Buffer.concat(extents));
  }
  return items;
}

/** The properties of each item, in the order they apply. */
function itemProperties(meta: Box[]) {
  const iprp = boxes(box(meta, "iprp"));
  const all = boxes(box(iprp, "ipco"));
  const properties = new Map<number, Box[]>();
  for (const { type, body } of iprp) {
    if (type !== "ipma") continue;
    const wide = body[3]! & 1;
    const read = reader(body, 4);
    for (let left = read(4); left > 0; left--) {
      const id = read(body[0]! ? 4 : 2);
      const own: Box[] = [];
      for (let more = read(1); more > 0; more--) {
        const property = all[(read(wide ? 2 : 1) & (wide ? 0x7fff : 0x7f)) - 1];
        if (property) own.push(property);
      }
      properties.set(id, own);
    }
  }
  return properties;
}

const START_CODE = Buffer.from([0, 0, 0, 1]);

/** The parameter sets a tile's decoder needs, and how many bytes give each unit's length. */
function decoderSetup(config: Buffer) {
  const units: Buffer[] = [];
  const read = reader(config, 22);
  let at = 23;
  for (let arrays = read(1); arrays > 0; arrays--) {
    const count = config.readUInt16BE(at + 1);
    at += 3;
    for (let unit = 0; unit < count; unit++) {
      const end = at + 2 + config.readUInt16BE(at);
      units.push(START_CODE, config.subarray(at + 2, end));
      at = end;
    }
  }
  return { units, lengthBytes: (config[21]! & 3) + 1 };
}

/** The HEVC pictures an iPhone photo is cut into, as one stream, and how to put them together. */
function readPhoto(file: Buffer) {
  const meta = boxes(box(boxes(file), "meta").subarray(4));
  const pitm = box(meta, "pitm");
  const primary = pitm[0] ? pitm.readUInt32BE(4) : pitm.readUInt16BE(4);
  const data = itemData(file, meta);
  const properties = itemProperties(meta);
  const own = properties.get(primary) ?? [];

  let tiles = [primary];
  let columns = 1;
  let rows = 1;
  const infos = boxes(box(meta, "iinf").subarray(box(meta, "iinf")[0] ? 8 : 6));
  const info = infos.find(
    ({ body }) =>
      (body[0] === 3 ? body.readUInt32BE(4) : body.readUInt16BE(4)) === primary,
  );
  const typeAt = info?.body[0] === 3 ? 10 : 8;
  if (info?.body.toString("latin1", typeAt, typeAt + 4) === "grid") {
    const grid = data.get(primary)!;
    rows = grid[2]! + 1;
    columns = grid[3]! + 1;
    const iref = box(meta, "iref");
    const idBytes = iref[0] ? 4 : 2;
    const made = boxes(iref.subarray(4)).find(
      ({ type, body }) =>
        type === "dimg" && body.readUIntBE(0, idBytes) === primary,
    );
    if (!made) throw new RangeError("The photo has no tiles.");
    const read = reader(made.body, idBytes);
    tiles = Array.from({ length: read(2) }, () => read(idBytes));
    if (tiles.length !== rows * columns)
      throw new RangeError("The photo has missing tiles.");
  }

  const stream: Buffer[] = [];
  for (const id of tiles) {
    const { units, lengthBytes } = decoderSetup(
      box(properties.get(id) ?? [], "hvcC"),
    );
    stream.push(...units);
    const tile = data.get(id) ?? Buffer.alloc(0);
    for (let at = 0; at < tile.length;) {
      const start = at + lengthBytes;
      const end = start + tile.readUIntBE(at, lengthBytes);
      stream.push(START_CODE, tile.subarray(start, end));
      at = end;
    }
  }

  const size = box(own, "ispe");
  const turns = own.flatMap(({ type, body }) => {
    if (type === "irot")
      return [
        [],
        ["transpose=cclock"],
        ["hflip", "vflip"],
        ["transpose=clock"],
      ][body[0]! & 3]!;
    if (type === "imir") return body[0]! & 1 ? ["hflip"] : ["vflip"];
    return [];
  });
  return {
    stream: Buffer.concat(stream),
    filters: [
      `tile=${columns}x${rows}`,
      `crop=${size.readUInt32BE(4)}:${size.readUInt32BE(8)}:0:0`,
      ...turns,
      "scale=out_color_matrix=bt601:out_range=pc",
      "format=yuvj420p",
    ],
    // Older iPhones give the profile to the tiles, not to the whole photo.
    profile: [...own, ...(properties.get(tiles[0]!) ?? [])]
      .find(
        ({ type, body }) =>
          type === "colr" && body.toString("latin1", 0, 4) === "prof",
      )
      ?.body.subarray(4),
  };
}

/** Puts a colour profile in a JPEG, in as many segments as it takes. */
function withProfile(jpeg: Buffer, profile: Buffer) {
  const room = 65_519;
  const count = Math.ceil(profile.length / room);
  const segments = Array.from({ length: count }, (_, index) => {
    const part = profile.subarray(index * room, (index + 1) * room);
    const head = Buffer.alloc(18);
    head.writeUInt16BE(0xffe2);
    head.writeUInt16BE(part.length + 16, 2);
    head.write("ICC_PROFILE\0", 4, "latin1");
    head[16] = index + 1;
    head[17] = count;
    return Buffer.concat([head, part]);
  });
  return Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)]);
}

/** Replaces the iPhone photos in an upload with JPEGs, leaving out those it cannot read. */
export async function convertHeicUploads(form: FormData) {
  const refused: { name: string; reason: string }[] = [];
  for (const field of new Set(form.keys())) {
    const values = form.getAll(field);
    if (!values.some((value) => value instanceof File && isHeic(value.name)))
      continue;
    form.delete(field);
    for (const value of values) {
      if (!(value instanceof File && isHeic(value.name))) {
        form.append(field, value);
        continue;
      }
      const photo = await heicToJpeg(Buffer.from(await value.arrayBuffer()));
      if ("reason" in photo)
        refused.push({ name: value.name, reason: photo.reason });
      else form.append(field, new File([photo.jpeg], jpegName(value.name)));
    }
  }
  return refused;
}

const UNREADABLE = {
  reason:
    "Cutroom cannot read this photo. Export it as a JPEG, then import that",
};

export const jpegName = (name: string) => name.replace(/\.[^.]+$/, ".jpg");

/**
 * An iPhone photo as an upright JPEG with its own colours, or why it cannot be read. FFmpeg before
 * 7.0 cannot open the file, though older versions decode the pictures inside it.
 */
export async function heicToJpeg(
  file: Buffer,
): Promise<{ jpeg: Buffer<ArrayBuffer> } | { reason: string }> {
  const ffmpeg = findFfBinary("ffmpeg", { configuredMustExist: true });
  if (!ffmpeg)
    return {
      reason:
        "iPhone photos need FFmpeg. Install it, then import the photo again",
    };
  let photo: ReturnType<typeof readPhoto>;
  try {
    photo = readPhoto(file);
  } catch (error) {
    if (error instanceof RangeError) return UNREADABLE;
    throw error;
  }
  const child = Bun.spawn(
    [
      ffmpeg,
      "-v",
      "error",
      "-f",
      "hevc",
      "-i",
      "pipe:0",
      "-vf",
      photo.filters.join(","),
      "-frames:v",
      "1",
      "-c:v",
      "mjpeg",
      "-qmin",
      "1",
      "-q:v",
      "1",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    { stdin: photo.stream, stdout: "pipe", stderr: "ignore", timeout: 60_000 },
  );
  const [output, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    child.exited,
  ]);
  if (code !== 0 || !output.byteLength) return UNREADABLE;
  const jpeg = Buffer.from(output);
  return {
    jpeg: photo.profile?.length ? withProfile(jpeg, photo.profile) : jpeg,
  };
}
