import { page, type Network } from './network.js';

export async function findProfiles(n: Network, q: URLSearchParams, term = '', suggest = false) {
  const { db, me } = n;
  const { max, since, limit } = page(q);
  return await n.accounts(
    (
      await db.all(
        `SELECT id FROM accounts WHERE disabled=0 AND id<$1 AND id>$2 AND (strpos(lower(username),lower($3))>0 OR strpos(lower(display_name),lower($4))>0)
 AND id NOT IN (SELECT target FROM relations WHERE actor=$5 AND kind IN ('block','mute') UNION SELECT actor FROM relations WHERE target=$6 AND kind='block')
 ${suggest ? "AND id<>$7 AND id NOT IN (SELECT target FROM relations WHERE actor=$8 AND kind='follow') ORDER BY (SELECT count(*) FROM relations WHERE target=accounts.id AND kind='follow') DESC," : 'ORDER BY'} id DESC LIMIT $${suggest ? 9 : 7}`,
        max,
        since,
        term,
        term,
        me,
        me,
        ...(suggest ? [me, me] : []),
        limit,
      )
    ).map((a) => Number(a.id)),
  );
}
