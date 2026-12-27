import { useEffect, useState } from 'react';
import { api, type Me } from './api.js';
import { Account } from './Account.js';
import { Chat } from './Chat.js';
import { Join } from './Join.js';

export function App() {
  const code = /^\/join\/([\w-]+)\/?$/.exec(location.pathname)?.[1];
  return code ? <Join code={code} /> : <Genie />;
}
function Genie() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  useEffect(() => { api<Me>('/me').then(setMe, () => setMe(null)); }, []);
  if (me === undefined) return <p className="loading">Loading…</p>;
  return me ? <Chat me={me} setMe={setMe} /> : <Account onDone={setMe} />;
}
