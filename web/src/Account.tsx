import { useState, type FormEvent } from 'react';
import { api, type Me } from './api.js';

const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
export const DIETS = [['veg', 'Vegetarian'], ['eggetarian', 'Vegetarian + egg'], ['jain', 'Jain'], ['nonveg', 'Non-vegetarian']];
export const ALLERGENS = [['peanut', 'Peanut'], ['tree_nut', 'Tree nuts'], ['dairy', 'Dairy'], ['gluten', 'Gluten'], ['soy', 'Soy'], ['egg', 'Egg'], ['shellfish', 'Shellfish']];

function ProfileFields({ me }: { me?: Me }) {
  const [at, setAt] = useState<{ lat: number; lng: number } | null>(null);
  const [city, setCity] = useState(me?.city ?? 'Bengaluru');
  const [note, setNote] = useState('');
  const pos = at ?? (me && me.city === city ? { lat: me.lat, lng: me.lng } : null);
  return <>
    <label>Name<input name="name" defaultValue={me?.name} maxLength={80} required autoComplete="name" /></label>
    <div className="pair">
      <label>City<select name="city" value={city} onChange={e => { setCity(e.target.value); setAt(null); }}>{CITIES.map(c => <option key={c}>{c}</option>)}</select></label>
      <label>Usual budget (₹)<input name="budget" type="number" min={1} max={100000} defaultValue={me?.budget ?? 500} required /></label>
    </div>
    <label>Delivery address<input name="address" defaultValue={me?.address} maxLength={200} required autoComplete="street-address" /></label>
    {pos && <><input type="hidden" name="lat" value={pos.lat} /><input type="hidden" name="lng" value={pos.lng} /></>}
    <button type="button" className="link" onClick={() => navigator.geolocation?.getCurrentPosition(
      p => { setAt({ lat: p.coords.latitude, lng: p.coords.longitude }); setNote('Location added. Delivery times will use it.'); }, () => setNote('Could not read your location. Times will use the city centre.'))}>Use my location for delivery times</button>
    {note && <small role="status">{note}</small>}
    <label>Diet<select name="diet" defaultValue={me?.diet ?? 'veg'}>{DIETS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
    <fieldset><legend>Allergies</legend>{ALLERGENS.map(([v, l]) => <label key={v} className="chip"><input type="checkbox" name="allergens" value={v} defaultChecked={me?.allergens.includes(v!)} />{l}</label>)}</fieldset>
  </>;
}
const read = (form: HTMLFormElement) => {
  const f = new FormData(form), s = (k: string) => (f.get(k) as string | null) ?? undefined;
  return { name: s('name'), city: s('city'), address: s('address'), diet: s('diet'), allergens: f.getAll('allergens'), budget: Number(s('budget')), ...(s('lat') ? { lat: Number(s('lat')), lng: Number(s('lng')) } : {}) };
};

export function Account({ onDone }: { onDone: (m: Me) => void }) {
  const [signup, setSignup] = useState(true), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setBusy(true); setError('');
    const form = e.currentTarget, f = new FormData(form), cred = { email: f.get('email'), password: f.get('password') };
    try { onDone(await api<Me>(signup ? '/auth/signup' : '/auth/login', 'POST', signup ? { ...read(form), ...cred } : cred)); }
    catch (x) { setError((x as Error).message); setBusy(false); }
  }
  async function demo() {
    setBusy(true); setError('');
    try { onDone(await api<Me>('/auth/demo', 'POST')); } catch (x) { setError((x as Error).message); setBusy(false); }
  }
  return <main className="account">
    <section className="pitch"><b className="brand">Twiggy Genie</b><h1>Say what you feel like eating.</h1>
      <p>Genie finds it, checks it against your diet and allergies, and orders only after you say yes.</p>
      <div className="demo"><button type="button" disabled={busy} onClick={demo}>Try a demo account</button><small>No sign-up. Vegetarian, allergic to peanuts, in Bengaluru. No real food is ordered.</small></div></section>
    <form onSubmit={submit}>
      <h2>{signup ? 'Create your account' : 'Log in'}</h2>
      <label>Email<input name="email" type="email" required autoComplete="email" /></label>
      <label>Password<input name="password" type="password" minLength={signup ? 8 : 1} required autoComplete={signup ? 'new-password' : 'current-password'} />{signup && <small>At least 8 characters</small>}</label>
      {signup && <ProfileFields />}
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>{signup ? 'Create account' : 'Log in'}</button>
      <button type="button" className="link" onClick={() => { setSignup(!signup); setError(''); }}>{signup ? 'I already have an account' : 'Create an account'}</button>
    </form>
  </main>;
}

export function Settings({ me, onSaved, onClose }: { me: Me; onSaved: (m: Me) => void; onClose: () => void }) {
  const [error, setError] = useState(''), [token, setToken] = useState('');
  return <div className="modal" onKeyDown={e => e.key === 'Escape' && onClose()}><div role="dialog" aria-modal="true" aria-label="Profile">
    <form onSubmit={async e => { e.preventDefault(); try { onSaved(await api<Me>('/me', 'PUT', read(e.currentTarget))); onClose(); } catch (x) { setError((x as Error).message); } }}>
      <h2>Profile</h2><ProfileFields me={me} />
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row"><button className="primary">Save profile</button><button type="button" onClick={onClose}>Close</button></div>
    </form>
    <section className="connect"><h3>Order from Claude, Cursor or another assistant</h3>
      <p>MCP address: <code>{location.origin}/mcp</code></p>
      {token ? <><p>Your token, shown once. Anyone holding it can order as you.</p><code className="token">{token}</code></>
        : <button type="button" onClick={async () => { try { setToken((await api('/me/mcp-token', 'POST')).token); } catch (x) { setError((x as Error).message); } }}>Create access token</button>}
      <p><small>Creating a new token turns off the previous one.</small></p></section>
  </div></div>;
}
