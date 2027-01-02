import type { Network } from './network.js';
import { check, field, iso, type Input } from './store.js';

export async function uploadMedia(n: Network, body: Input) {
  const { db, me } = n;
  n.signed();
  const file = body.file;
  check(
    file instanceof Uint8Array && file.length > 0 && file.length <= 4194304,
    'Choose an image up to 4 MiB',
  );
  const head = Buffer.from(file.subarray(0, 12));
  const mime =
    head.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      ? 'image/png'
      : head.subarray(0, 3).toString('hex') === 'ffd8ff'
        ? 'image/jpeg'
        : head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP'
          ? 'image/webp'
          : null;
  check(mime, 'Upload a PNG, JPEG or WebP image');
  const description = field(body.description, 1000, 'Image description');
  await db.run('DELETE FROM media WHERE post IS NULL AND created_at<$1', iso(Date.now() - 86400000));
  check(
    Number(
      (await db.one('SELECT count(*) AS count FROM media WHERE owner=$1 AND post IS NULL', me))?.count,
    ) < 20,
    'Attach pending uploads first',
    429,
  );
  const id = Number(
    (
      await db.run(
        'INSERT INTO media(owner,mime,data,description,created_at) VALUES($1,$2,$3,$4,$5) RETURNING id',
        me,
        mime,
        file,
        description,
        iso(),
      )
    ).id,
  );
  return n.attachment({ id, description });
}
