import React, { useState, useRef, useEffect } from 'react';
import QRCode from 'qrcode';
import { newSessionKey, keyFromHash, seal, unseal } from './utils/sessionCrypto';
import {
  Mic, Upload, Square, FileAudio, Clipboard, ClipboardCheck,
  RotateCcw, AlertCircle, CheckCircle2, Loader2, Smartphone, Send, Settings, X, FileText,
} from 'lucide-react';
import { isExtensionRuntime, getExtensionConfig, ExtensionConfig } from './services/extensionConfig';

// ── Types ──────────────────────────────────────────────────────────────────────

type AppState = 'idle' | 'recording' | 'captured' | 'transcribing' | 'done' | 'error' | 'sent';
type ViewMode = 'desktop' | 'phone';
type DictationMode = 'consultation' | 'certificate' | 'insurance' | 'insurance_doc';
interface UploadedFile { name: string; mimeType: string; data: string; }
interface SyncedResult {
  mode?: DictationMode; history?: ClinicalHistory; examination?: string; assessment_and_plan?: string;
  document?: string; icd10_codes?: ICD10Code[]; cpt_codes?: CPTCode[];
}
interface PhonePhoto { id: number; file: UploadedFile; status: 'sending' | 'sent' | 'failed'; }
type MicTarget = 'request' | 'dictation';

interface ClinicalHistory {
  chief_complaint: string;
  hpi: string;
  past_medical_history: string;
  medications: string;
  allergies: string;
  social_history: string;
}
interface ICD10Code { code: string; description: string; side?: string; sideEvidence?: string; modifier?: string; warning?: string; }
type CPTCode = ICD10Code;

const fullCode = (c: ICD10Code) => c.modifier ? `${c.code}-${c.modifier}` : c.code;
// A flagged code keeps its flag when pasted into another system
const codeLine = (c: ICD10Code) => `${fullCode(c)} — ${c.description}${c.warning ? ` [CHECK SIDE: ${c.warning}]` : ''}`;

// ── Constants ─────────────────────────────────────────────────────────────────

const LOADING_MESSAGES = [
  'Sending audio for processing…',
  'Listening to the consultation…',
  'Extracting clinical history…',
  'Documenting examination findings…',
  'Generating ICD-10 codes…',
  'Generating CPT codes…',
  'Almost there — longer recordings take up to a minute…',
];

const INSURANCE_LOADING_MESSAGES = [
  'Reading your request and documents…',
  'Working out what the insurer needs…',
  'Drafting the letter…',
  'Suggesting ICD-10 and CPT codes…',
  'Almost there — this can take up to a minute…',
];

const REQUEST_EXAMPLES = [
  'Justification for MRI',
  'Justification for surgical management',
  'Reply to claim rejection',
  'Request for pre-authorisation',
];

const MAX_ATTACHMENTS = 10;
// Vercel rejects request bodies over 4.5 MB; stay under it with room for the text fields.
const MAX_ATTACHMENT_BASE64_CHARS = 3_300_000;
const MAX_IMAGE_DIMENSION = 1800;

const EMPTY_HISTORY: ClinicalHistory = {
  chief_complaint: '', hpi: '', past_medical_history: '',
  medications: '', allergies: '', social_history: '',
};

const SESSION_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatTime(s: number): string {
  return `${Math.floor(s / 60).toString().padStart(2, '0')}:${(s % 60).toString().padStart(2, '0')}`;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve((reader.result as string).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}


function joinText(prev: string, add: string, separator: string): string {
  return prev.trim() ? `${prev.trimEnd()}${separator}${add}` : add;
}

// Downscale + re-encode screenshots so several fit under the upload limit; fall back to the original bytes.
async function imageToUploaded(file: Blob, name: string, maxDimension = MAX_IMAGE_DIMENSION, quality = 0.85): Promise<UploadedFile> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    return { name: name.replace(/\.[^.]+$/, '') + '.jpg', mimeType: 'image/jpeg', data: dataUrl.split(',')[1] };
  } catch {
    return { name, mimeType: file.type || 'image/png', data: await blobToBase64(file) };
  }
}

function generateSessionId(): string {
  return Array.from({ length: 9 }, (_, i) =>
    i === 4 ? '-' : SESSION_CHARS[Math.floor(Math.random() * SESSION_CHARS.length)]
  ).join('');
}

const phoneLink = (sessionId: string, key: string) =>
  `${window.location.origin}${window.location.pathname}?s=${sessionId}#k=${key}`;

async function buildQRDataUrl(url: string): Promise<string> {
  return QRCode.toDataURL(url, {
    width: 180, margin: 2,
    color: { dark: '#38bdf8', light: '#0d1f38' },
  });
}

// ── App ───────────────────────────────────────────────────────────────────────

export default function App() {
  const [viewMode, setViewMode] = useState<ViewMode>('desktop');
  const [appState, setAppState] = useState<AppState>('idle');
  const [sessionId, setSessionId] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [sessionKey, setSessionKey] = useState('');
  const [linkCopied, setLinkCopied] = useState(false);

  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioMimeType, setAudioMimeType] = useState('audio/webm');
  const [recordingSeconds, setRecordingSeconds] = useState(0);

  const [dictationMode, setDictationMode] = useState<DictationMode>('consultation');
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFile[]>([]);
  const [desktopGone, setDesktopGone] = useState(false);

  // Insurance workspace (desktop) + phone dictation
  const [insRequest, setInsRequest] = useState('');
  const [insPasted, setInsPasted] = useState('');
  const [insDictation, setInsDictation] = useState('');
  const [insError, setInsError] = useState<string | null>(null);
  const [phoneDictation, setPhoneDictation] = useState('');
  const [dictationSendFailed, setDictationSendFailed] = useState(false);
  const [phonePhotos, setPhonePhotos] = useState<PhonePhoto[]>([]);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const desktopModeRef = useRef<string | null>(null);
  const [micTarget, setMicTarget] = useState<MicTarget | null>(null);
  const [micPhase, setMicPhase] = useState<'idle' | 'recording' | 'processing'>('idle');
  const [micSeconds, setMicSeconds] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);

  const [history, setHistory] = useState<ClinicalHistory>(EMPTY_HISTORY);
  const [examination, setExamination] = useState('');
  const [assessmentAndPlan, setAssessmentAndPlan] = useState('');
  const [documentText, setDocumentText] = useState('');
  const [icd10Codes, setIcd10Codes] = useState<ICD10Code[]>([]);
  const [cptCodes, setCptCodes] = useState<CPTCode[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loadingMsgIndex, setLoadingMsgIndex] = useState(0);

  const [noteCopied, setNoteCopied] = useState(false);
  const [icdCopied, setIcdCopied] = useState(false);
  const [cptCopied, setCptCopied] = useState(false);
  const [extensionConfig, setExtensionConfig] = useState<ExtensionConfig | null>(null);

  const runningInExtension = isExtensionRuntime();

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const loadingRef = useRef<number | null>(null);
  const pollRef = useRef<number | null>(null);
  const micRecorderRef = useRef<MediaRecorder | null>(null);
  const micChunksRef = useRef<Blob[]>([]);
  const micTimerRef = useRef<number | null>(null);
  const pullingDictationRef = useRef(false);

  const loadingMessages = dictationMode === 'insurance_doc' ? INSURANCE_LOADING_MESSAGES : LOADING_MESSAGES;

  // ── Mount: load extension config + detect phone mode ──────────────────────

  useEffect(() => {
    if (runningInExtension) {
      getExtensionConfig().then(setExtensionConfig);
    }

    const params = new URLSearchParams(window.location.search);
    const s = params.get('s');
    if (s) {
      setViewMode('phone');
      setSessionId(s);
      setSessionKey(keyFromHash(window.location.hash));
    } else {
      const id = generateSessionId();
      setSessionId(id);
      const key = newSessionKey();
      setSessionKey(key);
      buildQRDataUrl(phoneLink(id, key)).then(setQrDataUrl).catch(console.error);
    }
  }, [runningInExtension]);

  // ── Desktop polling for phone results ─────────────────────────────────────
  // Poll continuously (not just when idle) so new patient results are picked
  // up even while the doctor is still viewing the previous patient's results.

  useEffect(() => {
    if (viewMode !== 'desktop' || !sessionId || runningInExtension) return;

    pollRef.current = window.setInterval(async () => {
      try {
        const res = await fetch(`/api/session?id=${sessionId}`);
        const data = await res.json();
        if (data.ready) {
          // Don't clearInterval — keep polling so next patient's results are picked up automatically
          const r = await unseal<SyncedResult>(sessionKey, sessionId, 'result', data.payload);
          // Show the result the way the phone produced it, whatever mode this screen was in
          setDictationMode(r.mode || 'consultation');
          setHistory(r.history || EMPTY_HISTORY);
          setExamination(r.examination || '');
          setAssessmentAndPlan(r.assessment_and_plan || '');
          setDocumentText(r.document || '');
          setIcd10Codes(r.icd10_codes || []);
          setCptCodes(r.cpt_codes || []);
          setAppState('done');
        }
      } catch { /* network blip — keep polling */ }
    }, 3000);

    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [viewMode, sessionId, sessionKey, runningInExtension]);

  // ── Desktop pulls dictation typed/spoken on the phone ──────────────────────
  // Only while the workspace is showing, so a chunk for the next patient waits
  // in Redis rather than being wiped when the doctor clicks New.

  useEffect(() => {
    if (viewMode !== 'desktop' || !sessionId || runningInExtension) return;
    if (dictationMode !== 'insurance_doc' || appState !== 'idle') return;

    const pull = async () => {
      if (pullingDictationRef.current) return;
      pullingDictationRef.current = true;
      try {
        const res = await fetch(`/api/session?dict=${sessionId}`);
        const data = await res.json();
        const chunks: string[] = Array.isArray(data.chunks) ? data.chunks : [];
        // Anything that won't decrypt is removed too (so it can't block the queue) and reported
        const unreadable = () => setInsError('Something sent from the phone could not be opened. Scan the QR code again and resend it.');
        // Acknowledge first: if this fails nothing is added, so a retry can't duplicate it
        if (chunks.length > 0) {
          const opened = await Promise.all(chunks.map(c =>
            unseal<string>(sessionKey, sessionId, 'dictation', c).catch(() => { unreadable(); return ''; })));
          const ack = await fetch(`/api/session?dict=${sessionId}&consumed=${chunks.length}`, { method: 'DELETE' });
          if (ack.ok) setInsDictation(prev => opened.reduce((acc, t) => joinText(acc, t, '\n\n'), prev));
        }

        const { photo } = await (await fetch(`/api/session?photo=${sessionId}`)).json();
        if (photo) {
          const file = await unseal<UploadedFile>(sessionKey, sessionId, 'photo', photo).catch(() => { unreadable(); return null; });
          const ack = await fetch(`/api/session?photo=${sessionId}`, { method: 'DELETE' });
          if (ack.ok && file) setUploadedFiles(prev => [...prev, file]);
        }
      } catch { /* network blip — try again next tick */ }
      finally { pullingDictationRef.current = false; }
    };

    pull();
    const t = window.setInterval(pull, 3000);
    return () => clearInterval(t);
  }, [viewMode, sessionId, sessionKey, runningInExtension, dictationMode, appState]);

  // ── Desktop heartbeat — lets phone detect if desktop session changed ────────

  useEffect(() => {
    if (viewMode !== 'desktop' || !sessionId || runningInExtension) return;
    const ping = () => fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, heartbeat: true, mode: dictationMode }),
    }).catch(() => {});
    ping(); // immediate ping on mount
    const hb = window.setInterval(ping, 20000);
    return () => clearInterval(hb);
  }, [viewMode, sessionId, runningInExtension, dictationMode]);

  // ── Phone follows the computer's dictation type (a manual choice sticks until the computer changes) ──

  useEffect(() => {
    if (viewMode !== 'phone' || !sessionId || appState !== 'idle') return;
    const follow = async () => {
      try {
        const data = await (await fetch(`/api/session?alive=${sessionId}`)).json();
        const known = ['consultation', 'certificate', 'insurance', 'insurance_doc'];
        if (known.includes(data.mode) && data.mode !== desktopModeRef.current) {
          desktopModeRef.current = data.mode;
          setDictationMode(data.mode as DictationMode);
        }
      } catch { /* ignore */ }
    };
    follow();
    const t = window.setInterval(follow, 8000);
    return () => clearInterval(t);
  }, [viewMode, sessionId, appState]);

  // ── Phone heartbeat check — detects if desktop was refreshed ────────────────

  useEffect(() => {
    if (viewMode !== 'phone' || !sessionId || appState !== 'sent') return;
    setDesktopGone(false);
    const check = async () => {
      try {
        const res = await fetch(`/api/session?alive=${sessionId}`);
        const data = await res.json();
        setDesktopGone(!data.alive);
      } catch { /* ignore */ }
    };
    check();
    const hb = window.setInterval(check, 10000);
    return () => clearInterval(hb);
  }, [viewMode, sessionId, appState]);

  // ── Loading message cycle ──────────────────────────────────────────────────

  useEffect(() => {
    if (appState === 'transcribing') {
      setLoadingMsgIndex(0);
      loadingRef.current = window.setInterval(() => {
        setLoadingMsgIndex(i => (i + 1) % loadingMessages.length);
      }, 3500);
    } else {
      if (loadingRef.current) clearInterval(loadingRef.current);
    }
    return () => { if (loadingRef.current) clearInterval(loadingRef.current); };
  }, [appState]);

  // ── Recording ──────────────────────────────────────────────────────────────

  const stopTimer = () => { if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; } };

  const startRecording = async () => {
    setErrorMessage(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferred = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
      const mimeType = preferred.find(t => MediaRecorder.isTypeSupported(t)) || '';
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      chunksRef.current = [];

      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach(t => t.stop());
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        setAudioMimeType(recorder.mimeType || 'audio/webm');
        setAudioBlob(blob);
        setAppState('captured');
      };

      recorder.start(1000);
      mediaRecorderRef.current = recorder;
      setRecordingSeconds(0);
      setAppState('recording');
      timerRef.current = window.setInterval(() => setRecordingSeconds(s => s + 1), 1000);
    } catch (err: unknown) {
      const e = err as Error;
      setErrorMessage(
        e.name === 'NotAllowedError'
          ? 'Microphone access denied. Please allow mic access in your browser and try again.'
          : `Could not start recording: ${e.message}`
      );
    }
  };

  const stopRecording = () => {
    stopTimer();
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
  };

  // ── Upload ─────────────────────────────────────────────────────────────────

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMessage(null);
    setAudioBlob(file);
    setAudioMimeType(file.type || 'audio/mpeg');
    setRecordingSeconds(0);
    setAppState('captured');
    e.target.value = '';
  };

  // ── Transcribe ─────────────────────────────────────────────────────────────

  const apiTarget = () => {
    const endpoint = runningInExtension && extensionConfig
      ? `${extensionConfig.apiBaseUrl}/api/transcribe`
      : '/api/transcribe';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (runningInExtension && extensionConfig?.accessCode) {
      headers['X-Access-Code'] = extensionConfig.accessCode;
    }
    return { endpoint, headers };
  };

  const postDictationToDesktop = async (text: string): Promise<boolean> => {
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, dictation: await seal(sessionKey, sessionId, 'dictation', text) }),
      });
      return res.ok;
    } catch {
      return false;
    }
  };

  const transcribe = async () => {
    if (!audioBlob) return;

    if (runningInExtension && !extensionConfig?.apiBaseUrl) {
      setErrorMessage('Set your organisation\'s server URL in Settings before transcribing.');
      setAppState('error');
      return;
    }

    setAppState('transcribing');
    setErrorMessage(null);

    // In the Insurance + Docs mode a recording is only dictation: it becomes text for the workspace
    const dictateOnly = dictationMode === 'insurance_doc';

    try {
      const base64 = await blobToBase64(audioBlob);

      const estimatedBytes = base64.length * 0.75;
      if (estimatedBytes > 4_000_000) {
        setErrorMessage(
          'Warning: this audio file is large and may exceed the 4.5 MB upload limit. ' +
          'If this fails, try a shorter recording (under 10 minutes).'
        );
      }

      const { endpoint, headers } = apiTarget();

      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ audioData: base64, mimeType: audioMimeType, mode: dictateOnly ? 'dictate' : dictationMode }),
      });

      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Server error ${response.status}`);

      if (dictateOnly) {
        const text = String(data.text || '').trim();
        if (!text) throw new Error('No speech was detected in that recording. Please try again.');
        if (viewMode === 'phone' && sessionId) {
          setPhoneDictation(text);
          setDictationSendFailed(!(await postDictationToDesktop(text)));
          setAppState('sent');
        } else {
          setInsDictation(prev => joinText(prev, text, '\n\n'));
          setAudioBlob(null);
          setAppState('idle');
        }
        return;
      }

      const h = data.history || EMPTY_HISTORY;
      const ex = data.examination || '';
      const ap = data.assessment_and_plan || '';
      const doc = data.document || '';
      const icd = data.icd10_codes || [];
      const cpt = data.cpt_codes || [];

      setHistory(h);
      setExamination(ex);
      setAssessmentAndPlan(ap);
      setDocumentText(doc);
      setIcd10Codes(icd);
      setCptCodes(cpt);

      // If on phone, push results to desktop session
      if (viewMode === 'phone' && sessionId) {
        try {
          const sync = await fetch('/api/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, payload: await seal(sessionKey, sessionId, 'result', {
              mode: dictationMode, history: h, examination: ex, assessment_and_plan: ap, document: doc, icd10_codes: icd, cpt_codes: cpt,
            }) }),
          });
          if (!sync.ok) throw new Error(`Session sync failed (${sync.status})`);
          setAppState('sent');
        } catch {
          // Session sync failed — still show results locally
          setAppState('done');
        }
      } else {
        setAppState('done');
      }
    } catch (err: unknown) {
      const e = err as Error;
      setErrorMessage(e.message || 'Transcription failed. Please try again.');
      setAppState('error');
    }
  };

  // ── Clear / New session ────────────────────────────────────────────────────

  const clearSession = () => {
    stopTimer();
    setAppState('idle');
    setAudioBlob(null);
    setAudioMimeType('audio/webm');
    setRecordingSeconds(0);
    setHistory(EMPTY_HISTORY);
    setExamination('');
    setAssessmentAndPlan('');
    setDocumentText('');
    setUploadedFiles([]);
    setInsRequest('');
    setInsPasted('');
    setInsDictation('');
    setInsError(null);
    setMicError(null);
    setPhonePhotos([]);
    setPhotoError(null);
    setPhoneDictation('');
    setDictationSendFailed(false);
    setIcd10Codes([]);
    setCptCodes([]);
    setErrorMessage(null);
    setNoteCopied(false);
    setIcdCopied(false);
    setCptCopied(false);

    // Keep the same session ID and QR — no re-scan needed
    // But clear the Redis key so stale data isn't immediately re-fetched
    if (viewMode === 'desktop' && sessionId && !runningInExtension) {
      fetch(`/api/session?id=${sessionId}`, { method: 'DELETE' }).catch(() => {});
    }
  };

  // ── Insurance workspace: attachments, paste, dictation, generate ───────────

  const attachmentChars = uploadedFiles.reduce((n, f) => n + f.data.length, 0);
  const attachmentsTooLarge = attachmentChars > MAX_ATTACHMENT_BASE64_CHARS;

  const addAttachments = async (files: File[]) => {
    setInsError(null);
    const accepted = files.filter(f => f.type.startsWith('image/') || f.type === 'application/pdf');
    if (accepted.length < files.length) {
      setInsError('Only images and PDFs can be attached. Paste other documents as text into the text box.');
    }
    const room = MAX_ATTACHMENTS - uploadedFiles.length;
    if (accepted.length > room) {
      setInsError(`You can attach up to ${MAX_ATTACHMENTS} files.`);
    }
    const encoded: UploadedFile[] = [];
    for (const f of accepted.slice(0, Math.max(room, 0))) {
      const generic = !f.name || /^image\.\w+$/i.test(f.name);
      const name = generic ? `screenshot-${uploadedFiles.length + encoded.length + 1}.png` : f.name;
      encoded.push(f.type === 'application/pdf'
        ? { name, mimeType: f.type, data: await blobToBase64(f) }
        : await imageToUploaded(f, name));
    }
    if (encoded.length) setUploadedFiles(prev => [...prev, ...encoded]);
  };

  // Snipping Tool / Win+Shift+S / Cmd+Ctrl+Shift+4 put an image on the clipboard: Ctrl/Cmd+V anywhere in the workspace attaches it.
  const handleWorkspacePaste = (e: React.ClipboardEvent) => {
    const items = Array.from(e.clipboardData?.items || []);
    const images = items
      .filter(i => i.kind === 'file' && i.type.startsWith('image/'))
      .map(i => i.getAsFile())
      .filter((f): f is File => !!f);
    if (images.length === 0) return;
    // Copying cells/rich text can put both text and a picture on the clipboard — keep the text in text boxes
    const hasText = items.some(i => i.kind === 'string' && i.type === 'text/plain');
    const inTextBox = (e.target as HTMLElement).tagName === 'TEXTAREA';
    if (hasText && inTextBox) return;
    e.preventDefault();
    addAttachments(images);
  };

  const handleWorkspaceDrop = (e: React.DragEvent) => {
    e.preventDefault();
    addAttachments(Array.from(e.dataTransfer.files));
  };

  const sendPhoto = async (id: number, file: UploadedFile) => {
    let ok = false;
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, photo: await seal(sessionKey, sessionId, 'photo', file) }),
      });
      ok = res.ok;
    } catch { /* shown as failed below */ }
    setPhonePhotos(prev => prev.map(p => p.id === id ? { ...p, status: ok ? 'sent' : 'failed' } : p));
  };

  const addPhonePhotos = async (files: File[]) => {
    setPhotoError(null);
    for (const [i, f] of files.entries()) {
      const id = Date.now() + i;
      const name = `phone-photo-${id}.jpg`;
      let photo = await imageToUploaded(f, name, 1600, 0.75);
      if (photo.data.length > 650_000) photo = await imageToUploaded(f, name, 1200, 0.7);
      if (photo.data.length > 650_000) photo = await imageToUploaded(f, name, 1000, 0.6);
      if (!['image/jpeg', 'image/png'].includes(photo.mimeType) || photo.data.length > 700_000) {
        setPhotoError('That picture could not be prepared. Try taking it again with the camera.');
        continue;
      }
      setPhonePhotos(prev => [...prev, { id, file: photo, status: 'sending' }]);
      await sendPhoto(id, photo);
    }
  };

  // Plain function, not a component: a remount while the camera is open would lose the picture.
  const renderPhonePhotos = () => (
    <div className="rounded-2xl border border-slate-700 p-4 space-y-3" style={{ backgroundColor: '#0d1f38' }}>
      <p className="text-sm font-semibold text-white">Add documents to the insurance reply</p>
      <div className="grid grid-cols-2 gap-3">
        {[{ label: 'Take photo', camera: true }, { label: 'From gallery', camera: false }].map(o => (
          <label key={o.label}
            className="flex flex-col items-center gap-1 py-4 rounded-xl border border-dashed border-slate-600 text-sm text-slate-200 cursor-pointer">
            <Upload size={20} style={{ color: '#0891b2' }} />
            {o.label}
            <input type="file" accept="image/*" className="hidden"
              {...(o.camera ? { capture: 'environment' as const } : { multiple: true })}
              onChange={e => { addPhonePhotos(Array.from(e.target.files || [])); e.target.value = ''; }} />
          </label>
        ))}
      </div>
      {photoError && <p className="text-xs text-red-300">{photoError}</p>}
      {phonePhotos.length > 0 && (
        <div className="grid grid-cols-3 gap-2">
          {phonePhotos.map(p => (
            <div key={p.id} className="rounded-lg border border-slate-700 overflow-hidden">
              <img src={`data:${p.file.mimeType};base64,${p.file.data}`} alt="Photo of document" className="w-full h-20 object-cover" />
              {p.status === 'failed' ? (
                <button onClick={() => {
                  setPhonePhotos(prev => prev.map(x => x.id === p.id ? { ...x, status: 'sending' } : x));
                  sendPhoto(p.id, p.file);
                }} className="w-full text-xs py-1 text-red-300 underline">Retry</button>
              ) : (
                <p className="text-xs text-center py-1 text-slate-400">{p.status === 'sent' ? 'Sent ✓' : 'Sending…'}</p>
              )}
            </div>
          ))}
        </div>
      )}
      <p className="text-xs text-slate-500 leading-relaxed">
        Photos appear under "Insurance Reply + Docs" on the computer. Below, you can also record dictation.
      </p>
    </div>
  );

  const startMic = async (target: MicTarget) => {
    setMicError(null);
    if (runningInExtension && !extensionConfig?.apiBaseUrl) {
      setMicError('Set your organisation\'s server URL in Settings before dictating.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferred = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
      const mimeType = preferred.find(t => MediaRecorder.isTypeSupported(t)) || '';
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      micChunksRef.current = [];
      recorder.ondataavailable = (e) => { if (e.data.size > 0) micChunksRef.current.push(e.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach(t => t.stop());
        const type = recorder.mimeType || 'audio/webm';
        finishMic(target, new Blob(micChunksRef.current, { type }), type);
      };
      recorder.start(1000);
      micRecorderRef.current = recorder;
      setMicTarget(target);
      setMicPhase('recording');
      setMicSeconds(0);
      micTimerRef.current = window.setInterval(() => setMicSeconds(s => s + 1), 1000);
    } catch (err: unknown) {
      const e = err as Error;
      setMicError(
        e.name === 'NotAllowedError'
          ? 'Microphone access denied. Allow mic access in your browser, or dictate from your phone instead.'
          : `Could not start the microphone: ${e.message}`
      );
    }
  };

  const stopMic = () => {
    if (micTimerRef.current) { clearInterval(micTimerRef.current); micTimerRef.current = null; }
    if (micRecorderRef.current && micRecorderRef.current.state !== 'inactive') {
      micRecorderRef.current.stop();
    }
  };

  const finishMic = async (target: MicTarget, blob: Blob, mimeType: string) => {
    setMicPhase('processing');
    try {
      const { endpoint, headers } = apiTarget();
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ audioData: await blobToBase64(blob), mimeType, mode: 'dictate' }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Server error ${response.status}`);
      const text = String(data.text || '').trim();
      if (!text) throw new Error('No speech was detected. Please try again.');
      if (target === 'request') setInsRequest(prev => joinText(prev, text, ' '));
      else setInsDictation(prev => joinText(prev, text, '\n\n'));
    } catch (err: unknown) {
      setMicError((err as Error).message || 'Dictation failed. Please try again.');
    } finally {
      setMicPhase('idle');
      setMicTarget(null);
    }
  };

  const hasInsuranceInput =
    !!(insRequest.trim() || insPasted.trim() || insDictation.trim() || uploadedFiles.length > 0);

  const generateInsuranceReply = async () => {
    if (runningInExtension && !extensionConfig?.apiBaseUrl) {
      setInsError('Set your organisation\'s server URL in Settings before generating.');
      return;
    }
    if (attachmentsTooLarge) {
      setInsError('The attachments are too large to send together. Remove a file or use smaller screenshots.');
      return;
    }
    setInsError(null);
    setAppState('transcribing');
    try {
      const { endpoint, headers } = apiTarget();
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          mode: 'insurance_doc',
          request: insRequest,
          pastedText: insPasted,
          dictation: insDictation,
          attachments: uploadedFiles,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Server error ${response.status}`);
      setDocumentText(data.document || '');
      setIcd10Codes(data.icd10_codes || []);
      setCptCodes(data.cpt_codes || []);
      setAppState('done');
    } catch (err: unknown) {
      // Back to the workspace with everything the doctor entered still in place
      setInsError((err as Error).message || 'Could not generate the reply. Please try again.');
      setAppState('idle');
    }
  };

  const openSettings = () => {
    if (typeof chrome !== 'undefined' && chrome.runtime?.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    }
  };

  // ── Copy helpers ───────────────────────────────────────────────────────────

  const copy = async (text: string, setter: (v: boolean) => void) => {
    await navigator.clipboard.writeText(text);
    setter(true);
    setTimeout(() => setter(false), 2000);
  };

  const copyNote = () => {
    const lines = [
      `CHIEF COMPLAINT\n${history.chief_complaint}`,
      `\nHISTORY OF PRESENT ILLNESS\n${history.hpi}`,
      history.past_medical_history && history.past_medical_history !== 'Not discussed'
        ? `\nPAST MEDICAL HISTORY\n${history.past_medical_history}` : '',
      history.medications && history.medications !== 'Not discussed'
        ? `\nMEDICATIONS\n${history.medications}` : '',
      history.allergies && history.allergies !== 'Not discussed'
        ? `\nALLERGIES\n${history.allergies}` : '',
      history.social_history && history.social_history !== 'Not discussed'
        ? `\nSOCIAL HISTORY\n${history.social_history}` : '',
      examination && examination !== 'Not performed/discussed'
        ? `\nEXAMINATION\n${examination}` : '',
      assessmentAndPlan && assessmentAndPlan !== 'Not discussed'
        ? `\nASSESSMENT & PLAN\n${assessmentAndPlan}` : '',
    ].filter(Boolean).join('');
    copy(lines, setNoteCopied);
  };
  const copyIcd = () =>
    copy(icd10Codes.map(codeLine).join('\n'), setIcdCopied);
  const copyCpt = () =>
    copy(cptCodes.map(codeLine).join('\n'), setCptCopied);

  // ── Shared sub-components ──────────────────────────────────────────────────

  const CodeSection = ({
    title, codes, copied, onCopy, disclaimer,
  }: {
    title: string;
    codes: ICD10Code[];
    copied: boolean;
    onCopy: () => void;
    disclaimer?: string;
  }) => (
    <div className="rounded-2xl border border-slate-700 overflow-hidden" style={{ backgroundColor: '#0d1f38' }}>
      <div className="flex items-center justify-between px-6 py-4 border-b border-slate-700">
        <div>
          <h3 className="font-semibold text-white">{title}</h3>
          {disclaimer && <p className="text-xs text-amber-400 mt-0.5">{disclaimer}</p>}
        </div>
        {codes.length > 0 && (
          <button onClick={onCopy}
            className="flex items-center gap-2 text-sm px-3 py-1.5 rounded-lg transition-colors"
            style={{ color: copied ? '#22c55e' : '#94a3b8', backgroundColor: '#ffffff08' }}>
            {copied ? <ClipboardCheck size={15} /> : <Clipboard size={15} />}
            {copied ? 'Copied!' : 'Copy codes'}
          </button>
        )}
      </div>
      <div className="p-6">
        {codes.length === 0 ? (
          <p className="text-slate-500 italic text-sm">No codes were confidently identified from this conversation.</p>
        ) : (
          <div className="space-y-3">
            {codes.map((c, i) => (
              <div key={i} className="flex items-start gap-4 py-3 border-b border-slate-800 last:border-0">
                <span className="font-mono font-bold text-sm shrink-0 px-2 py-0.5 rounded"
                  style={{ backgroundColor: '#0891b215', color: '#0891b2', border: '1px solid #0891b230' }}>
                  {fullCode(c)}
                </span>
                <span className="text-slate-200 text-sm leading-relaxed">
                  {c.description}
                  {c.sideEvidence && <span className="block text-xs text-slate-500">Side from: “{c.sideEvidence}”</span>}
                  {c.warning && <span className="block text-xs text-amber-400 mt-1">⚠️ {c.warning}</span>}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );

  const MODES: { id: DictationMode; label: string; desc: string }[] = [
    { id: 'consultation',  label: 'Clinical Consultation',   desc: 'History, Exam & Codes' },
    { id: 'certificate',   label: 'Medical Certificate',     desc: 'Fitness / Leave cert' },
    { id: 'insurance',     label: 'Insurance Reply',         desc: 'Dictate letter to insurer' },
    { id: 'insurance_doc', label: 'Insurance Reply + Docs',  desc: 'Request, paste, snip & dictate' },
  ];

  const ModeSelector = () => (
    <div className="rounded-2xl border border-slate-700 overflow-hidden mb-4" style={{ backgroundColor: '#0d1f38' }}>
      <div className="px-5 py-3 border-b border-slate-700">
        <p className="text-xs font-semibold uppercase tracking-widest text-slate-400">Dictation Type</p>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-0">
        {MODES.map((m) => (
          <button key={m.id} onClick={() => setDictationMode(m.id)}
            className={`p-4 text-left transition-colors border-l first:border-l-0 border-t sm:border-t-0 border-slate-700 ${dictationMode === m.id ? '' : 'hover:bg-white/5'}`}
            style={dictationMode === m.id ? { backgroundColor: '#0891b215', borderBottom: '2px solid #0891b2' } : {}}>
            <p className={`text-sm font-semibold ${dictationMode === m.id ? 'text-cyan-400' : 'text-slate-300'}`}>{m.label}</p>
            <p className="text-xs text-slate-500 mt-0.5">{m.desc}</p>
          </button>
        ))}
      </div>
    </div>
  );

  // Plain function (not a component) on purpose: components declared inside App remount on every
  // keystroke, which would drop focus from the text boxes below.
  const micButton = (target: MicTarget) => {
    const active = micTarget === target;
    if (active && micPhase === 'recording') {
      return (
        <button onClick={stopMic}
          className="flex items-center gap-2 text-xs font-semibold px-3 py-1.5 rounded-lg text-white"
          style={{ backgroundColor: '#dc2626' }}>
          <Square size={12} fill="white" /> Stop · {formatTime(micSeconds)}
        </button>
      );
    }
    if (active && micPhase === 'processing') {
      return (
        <span className="flex items-center gap-2 text-xs text-slate-400 px-3 py-1.5">
          <Loader2 size={14} className="animate-spin" /> Converting to text…
        </span>
      );
    }
    return (
      <button onClick={() => startMic(target)} disabled={micPhase !== 'idle'}
        className="flex items-center gap-2 text-xs font-semibold px-3 py-1.5 rounded-lg border border-slate-600 text-slate-200 hover:border-cyan-500 disabled:opacity-40 disabled:hover:border-slate-600"
        style={{ backgroundColor: '#ffffff08' }}>
        <Mic size={14} style={{ color: '#0891b2' }} /> Dictate
      </button>
    );
  };

  const renderInsuranceWorkspace = () => (
    <div className="space-y-4" onPaste={handleWorkspacePaste}>
      {insError && (
        <div className="rounded-xl border border-red-500/40 px-4 py-3 text-sm text-red-300" style={{ backgroundColor: '#7f1d1d20' }}>
          {insError}
        </div>
      )}
      {micError && (
        <div className="rounded-xl border border-amber-500/40 px-4 py-3 text-sm text-amber-300" style={{ backgroundColor: '#78350f20' }}>
          {micError}
        </div>
      )}

      {/* 1 · Request */}
      <div className="rounded-2xl border border-slate-700 overflow-hidden" style={{ backgroundColor: '#0d1f38' }}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-slate-700">
          <p className="text-xs font-semibold uppercase tracking-widest text-slate-400">1 · What do you need written?</p>
          {micButton('request')}
        </div>
        <div className="p-4 space-y-3">
          <textarea value={insRequest} onChange={e => setInsRequest(e.target.value)} rows={3}
            placeholder="e.g. Justification for MRI lumbar spine — 6 weeks of radiating leg pain not responding to physiotherapy"
            className="w-full rounded-xl border border-slate-700 bg-transparent px-3 py-2 text-sm text-slate-100 placeholder-slate-600 focus:outline-none focus:border-cyan-500" />
          <div className="flex flex-wrap gap-2">
            {REQUEST_EXAMPLES.map(ex => (
              <button key={ex} onClick={() => setInsRequest(prev => prev.trim() ? prev : ex + ': ')}
                className="text-xs px-2.5 py-1 rounded-full border border-slate-700 text-slate-400 hover:text-white hover:border-cyan-500">
                {ex}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 2 · Documents */}
      <div className="rounded-2xl border border-slate-700 overflow-hidden" style={{ backgroundColor: '#0d1f38' }}>
        <div className="px-5 py-3 border-b border-slate-700">
          <p className="text-xs font-semibold uppercase tracking-widest text-slate-400">2 · Insurance query &amp; documents</p>
        </div>
        <div className="p-4 space-y-3">
          <textarea value={insPasted} onChange={e => setInsPasted(e.target.value)} rows={5}
            placeholder="Paste the insurer's query, clinical notes or report text here…"
            className="w-full rounded-xl border border-slate-700 bg-transparent px-3 py-2 text-sm text-slate-100 placeholder-slate-600 focus:outline-none focus:border-cyan-500" />

          <div tabIndex={0} onDragOver={e => e.preventDefault()} onDrop={handleWorkspaceDrop}
            className="flex flex-col items-center gap-1 text-center p-4 rounded-xl border border-dashed border-slate-600 focus:border-cyan-500 focus:outline-none hover:border-cyan-500 transition-colors">
            <Clipboard size={20} style={{ color: '#0891b2' }} />
            <p className="text-sm text-slate-300">Paste a screenshot here</p>
            <p className="text-xs text-slate-500">
              Snip with <kbd className="px-1 rounded bg-slate-800">Win</kbd>+<kbd className="px-1 rounded bg-slate-800">Shift</kbd>+<kbd className="px-1 rounded bg-slate-800">S</kbd>,
              then click here and press <kbd className="px-1 rounded bg-slate-800">Ctrl</kbd>+<kbd className="px-1 rounded bg-slate-800">V</kbd> (Mac: <kbd className="px-1 rounded bg-slate-800">⌘</kbd>+<kbd className="px-1 rounded bg-slate-800">V</kbd>)
            </p>
            <label className="text-xs text-cyan-400 hover:text-cyan-300 cursor-pointer underline mt-1">
              or browse for images / PDFs
              <input type="file" accept="image/*,.pdf" multiple className="hidden"
                onChange={e => { addAttachments(Array.from(e.target.files || [])); e.target.value = ''; }} />
            </label>
          </div>

          {uploadedFiles.length > 0 && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {uploadedFiles.map((f, i) => (
                  <div key={i} className="relative rounded-lg border border-slate-700 overflow-hidden bg-slate-900">
                    {f.mimeType.startsWith('image/') ? (
                      <img src={`data:${f.mimeType};base64,${f.data}`} alt={f.name} className="w-full h-24 object-cover object-top" />
                    ) : (
                      <div className="w-full h-24 flex items-center justify-center">
                        <FileText size={28} className="text-slate-500" />
                      </div>
                    )}
                    <p className="text-xs text-slate-400 truncate px-2 py-1">{f.name}</p>
                    <button onClick={() => setUploadedFiles(prev => prev.filter((_, j) => j !== i))}
                      aria-label={`Remove ${f.name}`}
                      className="absolute top-1 right-1 p-1 rounded-full bg-black/60 text-slate-200 hover:text-red-400">
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
              <p className={`text-xs ${attachmentsTooLarge ? 'text-red-400' : 'text-slate-500'}`}>
                {(attachmentChars * 0.75 / 1024 / 1024).toFixed(1)} MB of {(MAX_ATTACHMENT_BASE64_CHARS * 0.75 / 1024 / 1024).toFixed(1)} MB attached
                {attachmentsTooLarge ? ' — remove a file to continue' : ''}
              </p>
            </>
          )}
        </div>
      </div>

      {/* 3 · Dictation */}
      <div className="rounded-2xl border border-slate-700 overflow-hidden" style={{ backgroundColor: '#0d1f38' }}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-slate-700">
          <p className="text-xs font-semibold uppercase tracking-widest text-slate-400">3 · Dictation</p>
          {micButton('dictation')}
        </div>
        <div className="p-4 space-y-2">
          <textarea value={insDictation} onChange={e => setInsDictation(e.target.value)} rows={5}
            placeholder="Type here, press Dictate to use this computer's microphone, or dictate on your phone — it appears here automatically."
            className="w-full rounded-xl border border-slate-700 bg-transparent px-3 py-2 text-sm text-slate-100 placeholder-slate-600 focus:outline-none focus:border-cyan-500" />
          <p className="text-xs text-slate-500">You can edit the dictated text before generating the reply.</p>
        </div>
      </div>

      <button onClick={generateInsuranceReply}
        disabled={!hasInsuranceInput || micPhase !== 'idle' || attachmentsTooLarge}
        className="w-full py-3 px-5 rounded-xl font-semibold text-white disabled:opacity-40"
        style={{ backgroundColor: '#0891b2' }}>
        Generate reply
      </button>
    </div>
  );

  const RecordingUI = () => (
    <>
      {appState === 'idle' && (
        <>
        <ModeSelector />
        {dictationMode === 'insurance_doc' && (
          <div className="rounded-2xl border border-slate-700 px-5 py-4 mb-4 space-y-1" style={{ backgroundColor: '#0d1f38' }}>
            <p className="text-sm font-semibold text-white">Dictate for the Insurance workspace</p>
            <p className="text-xs text-slate-400 leading-relaxed">
              Your recording is converted to text and added to the Dictation box on the computer.
              Add the request and pasted text there, then generate the reply on the computer.
            </p>
          </div>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <button onClick={startRecording}
            className="group p-6 rounded-2xl border border-slate-700 hover:border-cyan-500 transition-all text-left"
            style={{ backgroundColor: '#0d1f38' }}>
            <div className="w-12 h-12 rounded-xl flex items-center justify-center mb-4"
              style={{ backgroundColor: '#0891b210', border: '1px solid #0891b230' }}>
              <Mic size={24} style={{ color: '#0891b2' }} />
            </div>
            <h3 className="font-semibold text-white mb-1">Record</h3>
            <p className="text-slate-400 text-sm">Use microphone to record live</p>
          </button>

          <label className="group p-6 rounded-2xl border border-slate-700 hover:border-cyan-500 transition-all cursor-pointer block"
            style={{ backgroundColor: '#0d1f38' }}>
            <div className="w-12 h-12 rounded-xl flex items-center justify-center mb-4"
              style={{ backgroundColor: '#0891b210', border: '1px solid #0891b230' }}>
              <Upload size={24} style={{ color: '#0891b2' }} />
            </div>
            <h3 className="font-semibold text-white mb-1">Upload Audio</h3>
            <p className="text-slate-400 text-sm">mp3, wav, m4a, webm</p>
            <input type="file" accept="audio/*" className="hidden" onChange={handleFileUpload} />
          </label>
        </div>
        </>
      )}

      {appState === 'recording' && (
        <div className="flex flex-col items-center space-y-8 py-8">
          <div className="relative flex items-center justify-center">
            <div className="absolute w-28 h-28 rounded-full animate-ping opacity-20" style={{ backgroundColor: '#dc2626' }} />
            <div className="w-16 h-16 rounded-full flex items-center justify-center relative z-10" style={{ backgroundColor: '#dc2626' }}>
              <Mic size={26} className="text-white" />
            </div>
          </div>
          <div className="text-center">
            <div className="text-4xl font-mono font-bold text-white">{formatTime(recordingSeconds)}</div>
            <p className="text-slate-400 mt-1">Recording…</p>
          </div>
          <button onClick={stopRecording}
            className="flex items-center gap-3 px-6 py-3 rounded-xl font-semibold text-white"
            style={{ backgroundColor: '#dc2626' }}>
            <Square size={18} fill="white" /> Stop Recording
          </button>
        </div>
      )}

      {appState === 'captured' && audioBlob && (
        <div className="flex flex-col items-center space-y-6 py-4">
          <div className="p-6 rounded-2xl border border-slate-700 w-full max-w-sm text-center space-y-3"
            style={{ backgroundColor: '#0d1f38' }}>
            <div className="w-12 h-12 rounded-xl flex items-center justify-center mx-auto"
              style={{ backgroundColor: '#0891b210', border: '1px solid #0891b230' }}>
              <FileAudio size={24} style={{ color: '#0891b2' }} />
            </div>
            <div>
              <p className="text-white font-semibold">Audio ready</p>
              <p className="text-slate-400 text-sm mt-1">
                {recordingSeconds > 0 ? `Recorded: ${formatTime(recordingSeconds)}` : `${(audioBlob.size / 1024 / 1024).toFixed(2)} MB`}
              </p>
            </div>
          </div>
          <div className="flex gap-3 w-full max-w-sm">
            <button onClick={transcribe}
              className="flex-1 py-3 px-5 rounded-xl font-semibold text-white"
              style={{ backgroundColor: '#0891b2' }}>
              Transcribe
            </button>
            <button onClick={clearSession}
              className="py-3 px-4 rounded-xl text-slate-400 border border-slate-700"
              style={{ backgroundColor: '#0d1f38' }}>
              <RotateCcw size={16} />
            </button>
          </div>
        </div>
      )}

      {appState === 'transcribing' && (
        <div className="flex flex-col items-center space-y-6 py-10">
          <Loader2 size={48} className="animate-spin" style={{ color: '#0891b2' }} />
          <div className="text-center space-y-2">
            <p className="text-white font-semibold">Processing…</p>
            <p className="text-slate-400 text-sm min-h-[36px]">{loadingMessages[loadingMsgIndex]}</p>
            <p className="text-slate-500 text-xs">Up to 60 seconds for longer recordings. Keep this page open.</p>
          </div>
        </div>
      )}
    </>
  );

  // ── Results ────────────────────────────────────────────────────────────────

  const NoteField = ({ label, value }: { label: string; value: string }) => {
    if (!value || value === 'Not discussed' || value === 'Not performed/discussed') return null;
    return (
      <div className="border-b border-slate-800 last:border-0 py-4 first:pt-0">
        <p className="text-xs font-semibold uppercase tracking-widest mb-1.5" style={{ color: '#0891b2' }}>{label}</p>
        <p className="text-slate-200 text-sm leading-relaxed whitespace-pre-wrap">{value}</p>
      </div>
    );
  };

  const modeLabel: Record<DictationMode, string> = {
    consultation: 'Clinical note ready',
    certificate: 'Medical certificate ready',
    insurance: 'Insurance reply ready',
    insurance_doc: 'Insurance reply ready',
  };

  const ResultsView = ({ showSyncBadge }: { showSyncBadge?: boolean }) => (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <CheckCircle2 size={22} style={{ color: '#22c55e' }} />
          <div>
            <h2 className="text-lg font-semibold text-white">{modeLabel[dictationMode]}</h2>
            {showSyncBadge && (
              <p className="text-xs text-cyan-400 flex items-center gap-1 mt-0.5">
                <Send size={11} /> Results also sent to your computer
              </p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {dictationMode === 'insurance_doc' && viewMode === 'desktop' && (
            <button onClick={() => setAppState('idle')}
              className="flex items-center gap-2 text-sm text-slate-200 px-3 py-2 rounded-lg border border-slate-600 hover:border-cyan-500"
              style={{ backgroundColor: '#0d1f38' }}>
              Edit &amp; regenerate
            </button>
          )}
          <button onClick={clearSession}
            className="flex items-center gap-2 text-sm text-slate-400 hover:text-white px-3 py-2 rounded-lg border border-slate-700"
            style={{ backgroundColor: '#0d1f38' }}>
            <RotateCcw size={13} /> New
          </button>
        </div>
      </div>

      {/* Document view for certificate / insurance */}
      {dictationMode !== 'consultation' && (
        <div className="rounded-2xl border border-slate-700 overflow-hidden" style={{ backgroundColor: '#0d1f38' }}>
          <div className="flex items-center justify-between px-6 py-4 border-b border-slate-700">
            <h3 className="font-semibold text-white">
              {dictationMode === 'certificate' ? 'Medical Certificate' : 'Insurance Reply Letter'}
            </h3>

            <button onClick={() => copy(documentText, setNoteCopied)}
              className="flex items-center gap-2 text-sm px-3 py-1.5 rounded-lg transition-colors"
              style={{ color: noteCopied ? '#22c55e' : '#94a3b8', backgroundColor: '#ffffff08' }}>
              {noteCopied ? <ClipboardCheck size={15} /> : <Clipboard size={15} />}
              {noteCopied ? 'Copied!' : 'Copy'}
            </button>
          </div>
          <div className="p-6">
            {documentText ? (
              <pre className="text-slate-200 text-sm leading-relaxed whitespace-pre-wrap font-sans">{documentText}</pre>
            ) : (
              <p className="text-slate-500 italic text-sm">No document could be generated. Check that the request, text or documents contain enough detail.</p>
            )}
          </div>
        </div>
      )}

      {/* Clinical Note view for consultation */}
      {dictationMode === 'consultation' && (
        <div className="rounded-2xl border border-slate-700 overflow-hidden" style={{ backgroundColor: '#0d1f38' }}>
          <div className="flex items-center justify-between px-6 py-4 border-b border-slate-700">
            <h3 className="font-semibold text-white">Clinical Note</h3>
            <button onClick={copyNote}
              className="flex items-center gap-2 text-sm px-3 py-1.5 rounded-lg transition-colors"
              style={{ color: noteCopied ? '#22c55e' : '#94a3b8', backgroundColor: '#ffffff08' }}>
              {noteCopied ? <ClipboardCheck size={15} /> : <Clipboard size={15} />}
              {noteCopied ? 'Copied!' : 'Copy note'}
            </button>
          </div>
          <div className="p-6 space-y-0">
            <NoteField label="Chief Complaint" value={history.chief_complaint} />
            <NoteField label="History of Present Illness" value={history.hpi} />
            <NoteField label="Past Medical History" value={history.past_medical_history} />
            <NoteField label="Medications" value={history.medications} />
            <NoteField label="Allergies" value={history.allergies} />
            <NoteField label="Social History" value={history.social_history} />
            <NoteField label="Examination" value={examination} />
            <NoteField label="Assessment & Plan" value={assessmentAndPlan} />
            {!history.chief_complaint && !history.hpi && !examination && (
              <p className="text-slate-500 italic text-sm">No clinical content could be extracted. The audio may contain no speech.</p>
            )}
          </div>
        </div>
      )}

      <CodeSection title="ICD-10 Codes" codes={icd10Codes} copied={icdCopied} onCopy={copyIcd} />

      {(dictationMode === 'consultation' || dictationMode === 'insurance_doc') && (
        <CodeSection
          title={dictationMode === 'insurance_doc' ? 'CPT Codes (requested service)' : 'CPT Codes'}
          codes={cptCodes}
          copied={cptCopied}
          onCopy={copyCpt}
          disclaimer="Suggested only — verify before billing"
        />
      )}

      <p className="text-center text-xs text-slate-600">
        This document exists only in your browser session. Refresh or close this tab to permanently delete it.
      </p>
    </div>
  );

  // ── Error view ─────────────────────────────────────────────────────────────

  const ErrorView = () => (
    <div className="flex flex-col items-center space-y-5 py-10">
      <div className="w-14 h-14 rounded-full flex items-center justify-center" style={{ backgroundColor: '#dc262615' }}>
        <AlertCircle size={28} style={{ color: '#dc2626' }} />
      </div>
      <div className="text-center space-y-1 max-w-md">
        <p className="text-white font-semibold">Transcription failed</p>
        <p className="text-slate-400 text-sm">{errorMessage}</p>
      </div>
      <button onClick={clearSession}
        className="flex items-center gap-2 px-5 py-3 rounded-xl font-medium text-white"
        style={{ backgroundColor: '#0891b2' }}>
        <RotateCcw size={15} /> Try again
      </button>
    </div>
  );

  // ── Phone view ─────────────────────────────────────────────────────────────

  if (viewMode === 'phone') {
    return (
      <div className="min-h-screen font-sans" style={{ backgroundColor: '#0a1628', color: '#f1f5f9' }}>
        <header className="border-b border-slate-800 px-5 py-4 flex items-center gap-3">
          <div className="w-7 h-7 rounded-lg flex items-center justify-center font-bold text-white text-sm"
            style={{ backgroundColor: '#0891b2' }}>D</div>
          <span className="font-semibold text-white">DocSphere Transcribe</span>
        </header>

        <main className="max-w-lg mx-auto px-4 py-8 space-y-6">
          <div className="text-center space-y-1">
            <p className="text-slate-400 text-sm">Session</p>
            <p className="font-mono font-bold text-lg tracking-widest" style={{ color: '#0891b2' }}>{sessionId}</p>
          </div>

          {!sessionKey && (
            <div className="rounded-xl border border-amber-500/40 px-4 py-3 text-center" style={{ backgroundColor: '#78350f20' }}>
              <p className="text-amber-400 text-sm font-semibold">Not securely connected</p>
              <p className="text-amber-300/70 text-xs mt-1">Scan the QR code on the computer again. Nothing can be sent to the computer until you do.</p>
            </div>
          )}

          {appState === 'sent' ? (
            <div className="flex flex-col items-center space-y-4 py-8">
              <div className="w-16 h-16 rounded-full flex items-center justify-center" style={{ backgroundColor: '#0891b220' }}>
                <Send size={28} style={{ color: '#0891b2' }} />
              </div>
              {dictationMode === 'insurance_doc' ? (
                <div className="text-center w-full space-y-3">
                  <div>
                    <p className="text-white font-semibold text-lg">
                      {dictationSendFailed ? 'Could not reach the computer' : 'Dictation sent!'}
                    </p>
                    <p className="text-slate-400 text-sm mt-1">
                      {dictationSendFailed
                        ? 'Tap Resend to try again.'
                        : 'It was added to the Dictation box in the Insurance workspace on the computer (open "Insurance Reply + Docs" there).'}
                    </p>
                  </div>
                  <p className="text-left text-sm text-slate-300 whitespace-pre-wrap rounded-xl border border-slate-700 px-4 py-3 max-h-48 overflow-y-auto"
                    style={{ backgroundColor: '#0d1f38' }}>
                    {phoneDictation}
                  </p>
                </div>
              ) : (
                <div className="text-center">
                  <p className="text-white font-semibold text-lg">Results sent!</p>
                  <p className="text-slate-400 text-sm mt-1">The computer should show the results automatically.</p>
                </div>
              )}
              {desktopGone && (
                <div className="w-full rounded-xl border border-amber-500/40 px-4 py-3 text-center" style={{ backgroundColor: '#78350f20' }}>
                  <p className="text-amber-400 text-sm font-semibold">⚠️ Computer session has changed</p>
                  <p className="text-amber-300/70 text-xs mt-1">The browser on the computer was closed or refreshed. Please rescan the new QR code, then tap Resend below.</p>
                </div>
              )}
              <button onClick={async () => {
                if (dictationMode === 'insurance_doc') {
                  setDictationSendFailed(!(await postDictationToDesktop(phoneDictation)));
                  return;
                }
                try {
                  await fetch('/api/session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId, payload: await seal(sessionKey, sessionId, 'result', {
                      mode: dictationMode, history, examination, assessment_and_plan: assessmentAndPlan, document: documentText, icd10_codes: icd10Codes, cpt_codes: cptCodes,
                    }) }),
                  });
                } catch { /* ignore */ }
              }}
                className="flex items-center gap-2 px-5 py-3 rounded-xl font-semibold border border-slate-600 text-slate-200"
                style={{ backgroundColor: '#0d1f38' }}>
                <Send size={16} /> Resend to Computer
              </button>
              <button onClick={clearSession}
                className="flex items-center gap-2 px-5 py-3 rounded-xl font-semibold text-white"
                style={{ backgroundColor: '#0891b2' }}>
                <RotateCcw size={16} /> {dictationMode === 'insurance_doc' ? 'Dictate More' : 'Record Next Patient'}
              </button>
              {dictationMode !== 'insurance_doc' && (
                <button onClick={() => setAppState('done')}
                  className="text-xs text-slate-500 underline">
                  View results on this phone
                </button>
              )}
            </div>
          ) : appState === 'done' ? (
            <ResultsView showSyncBadge />
          ) : appState === 'error' ? (
            <ErrorView />
          ) : (
            <>
              {dictationMode === 'insurance_doc' && appState === 'idle' && renderPhonePhotos()}
              <RecordingUI />
            </>
          )}
        </main>
      </div>
    );
  }

  // ── Desktop view ───────────────────────────────────────────────────────────

  return (
    <div className="min-h-screen font-sans" style={{ backgroundColor: '#0a1628', color: '#f1f5f9' }}>
      <header className="border-b border-slate-800 px-6 py-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg flex items-center justify-center font-bold text-white text-sm"
            style={{ backgroundColor: '#0891b2' }}>D</div>
          <div>
            <span className="font-semibold text-white tracking-tight">DocSphere</span>
            <span className="text-slate-400 ml-2 text-sm">Transcribe</span>
          </div>
        </div>
        <div className="flex items-center gap-4">
          <span className="text-xs text-slate-500 hidden sm:block">
            Audio and transcripts are not stored. Closing this page permanently deletes everything.
          </span>
          {runningInExtension && (
            <button onClick={openSettings} title="Settings"
              className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-white/5 transition-colors">
              <Settings size={18} />
            </button>
          )}
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-4 py-10">

        {(appState === 'done') && <ResultsView />}
        {(appState === 'error') && <ErrorView />}

        {(appState !== 'done' && appState !== 'error') && (
          <div className={`grid gap-6 ${appState === 'idle' && !runningInExtension ? 'grid-cols-1 lg:grid-cols-5' : 'grid-cols-1'}`}>

            {/* Left: record / upload / recording states */}
            <div className={appState === 'idle' && !runningInExtension ? 'lg:col-span-3 space-y-4' : ''}>
              {dictationMode === 'insurance_doc' && appState === 'idle' ? (
                <>
                  <ModeSelector />
                  {renderInsuranceWorkspace()}
                </>
              ) : (
                <RecordingUI />
              )}
            </div>

            {/* Right: phone session panel (web only, not in extension) */}
            {appState === 'idle' && !runningInExtension && (
              <div className="lg:col-span-2">
                <div className="rounded-2xl border border-slate-700 p-6 space-y-5 h-full"
                  style={{ backgroundColor: '#0d1f38' }}>
                  <div className="flex items-center gap-3">
                    <Smartphone size={18} style={{ color: '#0891b2' }} />
                    <h2 className="font-semibold text-white">Record on your phone</h2>
                  </div>
                  <p className="text-slate-400 text-sm leading-relaxed">
                    {dictationMode === 'insurance_doc'
                      ? 'Scan this QR code, and your phone can take photos of documents and dictate. Both appear in this workspace.'
                      : 'If your computer mic is blocked, scan this QR code on your phone. Results will appear here automatically.'}
                  </p>
                  <div className="flex justify-center">
                    {qrDataUrl ? (
                      <img src={qrDataUrl} alt="QR code" className="rounded-xl" width={160} height={160} />
                    ) : (
                      <div className="w-40 h-40 rounded-xl flex items-center justify-center border border-slate-700">
                        <Loader2 size={24} className="animate-spin text-slate-600" />
                      </div>
                    )}
                  </div>
                  <div className="text-center space-y-1">
                    <button
                      onClick={() => navigator.clipboard.writeText(phoneLink(sessionId, sessionKey))
                        .then(() => { setLinkCopied(true); window.setTimeout(() => setLinkCopied(false), 2000); })
                        .catch(() => {})}
                      className="text-xs text-slate-400 underline">
                      {linkCopied ? 'Link copied' : "Can't scan? Copy the secure phone link"}
                    </button>
                    <p className="text-xs text-slate-600">🔒 Phone ↔ computer transfers are encrypted</p>
                  </div>
                  <div className="flex items-center gap-2 justify-center pt-1">
                    <div className="w-2 h-2 rounded-full animate-pulse" style={{ backgroundColor: '#0891b2' }} />
                    <p className="text-xs text-slate-500">Waiting for phone…</p>
                  </div>
                  <p className="text-xs text-slate-600 text-center leading-relaxed pt-1">
                    Scan once per session. If you close or refresh this browser tab, a new QR code will appear and will need to be scanned again.
                  </p>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Inline warning (large file, etc.) */}
        {errorMessage && appState !== 'error' && (
          <div className="mt-4 flex gap-3 items-start p-4 rounded-xl border border-amber-500/30 text-amber-300 text-sm"
            style={{ backgroundColor: '#78350f15' }}>
            <AlertCircle size={16} className="shrink-0 mt-0.5" />
            <p>{errorMessage}</p>
          </div>
        )}

      </main>
    </div>
  );
}
