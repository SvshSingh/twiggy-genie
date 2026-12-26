/** Browser speech APIs: no audio passes through Twiggy's servers. en-IN copes with Hinglish. */
const Recognition = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
export const canListen = Boolean(Recognition);
export function listen(onText: (t: string) => void, onEnd: (final: string) => void) {
  const r = new Recognition();
  let heard = '';
  r.lang = 'en-IN'; r.interimResults = true;
  r.onresult = (e: any) => { heard = [...e.results].map((x: any) => x[0].transcript).join(''); onText(heard); };
  r.onend = () => onEnd(heard.trim());
  r.start();
  return () => r.stop();
}
export function speak(text: string) {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(text.replace(/\*\*/g, '').replace(/₹\s*(\d+)/g, '$1 rupees'));
  u.lang = /[\u0900-\u097F]/.test(text) ? 'hi-IN' : 'en-IN';
  speechSynthesis.speak(u);
}
export const stopSpeaking = () => window.speechSynthesis?.cancel();
