import React, { useState, useRef, useEffect } from 'react';
import QRCode from 'qrcode';
import {
  Mic, Upload, Square, FileAudio, Clipboard, ClipboardCheck,
  RotateCcw, AlertCircle, CheckCircle2, Loader2, Smartphone, Send, Settings,
} from 'lucide-react';
import { isExtensionRuntime, getExtensionConfig, ExtensionConfig } from './services/extensionConfig';

// ── Types ──────────────────────────────────────────────────────────────────────

type AppState = 'idle' | 'recording' | 'captured' | 'transcribing' | 'done' | 'error' | 'sent';
type ViewMode = 'desktop' | 'phone';
type DictationMode = 'consultation' | 'certificate' | 'insurance' | 'insurance_doc';
interface UploadedFile { name: string; mimeType: string; data: string; }

interface ClinicalHistory {
  chief_complaint: string;
  hpi: string;
  past_medical_history: string;
  medications: string;
  allergies: string;
  social_history: string;
}
interface ICD10Code { code: string; description: string; }
interface CPTCode { code: string; description: string; }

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


function generateSessionId(): string {
  return Array.from({ length: 9 }, (_, i) =>
    i === 4 ? '-' : SESSION_CHARS[Math.floor(Math.random() * SESSION_CHARS.length)]
  ).join('');
}

async function buildQRDataUrl(sessionId: string): Promise<string> {
  const url = `${window.location.origin}${window.location.pathname}?s=${sessionId}`;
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

  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioMimeType, setAudioMimeType] = useState('audio/webm');
  const [recordingSeconds, setRecordingSeconds] = useState(0);

  const [dictationMode, setDictationMode] = useState<DictationMode>('consultation');
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFile[]>([]);
  const [desktopGone, setDesktopGone] = useState(false);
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
    } else {
      const id = generateSessionId();
      setSessionId(id);
      buildQRDataUrl(id).then(setQrDataUrl).catch(console.error);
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
          setHistory(data.history || EMPTY_HISTORY);
          setExamination(data.examination || '');
          setAssessmentAndPlan(data.assessment_and_plan || '');
          setDocumentText(data.document || '');
          setIcd10Codes(data.icd10_codes || []);
          setCptCodes(data.cpt_codes || []);
          setAppState('done');
        }
      } catch { /* network blip — keep polling */ }
    }, 3000);

    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [viewMode, sessionId, runningInExtension]);

  // ── Desktop heartbeat — lets phone detect if desktop session changed ────────

  useEffect(() => {
    if (viewMode !== 'desktop' || !sessionId || runningInExtension) return;
    const ping = () => fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, heartbeat: true }),
    }).catch(() => {});
    ping(); // immediate ping on mount
    const hb = window.setInterval(ping, 20000);
    return () => clearInterval(hb);
  }, [viewMode, sessionId, runningInExtension]);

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
        setLoadingMsgIndex(i => (i + 1) % LOADING_MESSAGES.length);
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

  const transcribe = async () => {
    if (!audioBlob) return;

    if (runningInExtension && !extensionConfig?.apiBaseUrl) {
      setErrorMessage('Set your organisation\'s server URL in Settings before transcribing.');
      setAppState('error');
      return;
    }

    setAppState('transcribing');
    setErrorMessage(null);

    try {
      const base64 = await blobToBase64(audioBlob);

      const estimatedBytes = base64.length * 0.75;
      if (estimatedBytes > 4_000_000) {
        setErrorMessage(
          'Warning: this audio file is large and may exceed the 4.5 MB upload limit. ' +
          'If this fails, try a shorter recording (under 10 minutes).'
        );
      }

      const endpoint = runningInExtension && extensionConfig
        ? `${extensionConfig.apiBaseUrl}/api/transcribe`
        : '/api/transcribe';
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (runningInExtension && extensionConfig?.accessCode) {
        headers['X-Access-Code'] = extensionConfig.accessCode;
      }

      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ audioData: base64, mimeType: audioMimeType, mode: dictationMode, attachments: uploadedFiles }),
      });

      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Server error ${response.status}`);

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
          await fetch('/api/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, history: h, examination: ex, assessment_and_plan: ap, document: doc, icd10_codes: icd, cpt_codes: cpt }),
          });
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

  const handleDocumentUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    const encoded = await Promise.all(files.map(file => new Promise<UploadedFile>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const base64 = (reader.result as string).split(',')[1];
        resolve({ name: file.name, mimeType: file.type, data: base64 });
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    })));
    setUploadedFiles(prev => [...prev, ...encoded]);
    e.target.value = '';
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
    copy(icd10Codes.map(c => `${c.code} — ${c.description}`).join('\n'), setIcdCopied);
  const copyCpt = () =>
    copy(cptCodes.map(c => `${c.code} — ${c.description}`).join('\n'), setCptCopied);

  // ── Shared sub-components ──────────────────────────────────────────────────

  const CodeSection = ({
    title, codes, copied, onCopy, disclaimer,
  }: {
    title: string;
    codes: { code: string; description: string }[];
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
                  {c.code}
                </span>
                <span className="text-slate-200 text-sm leading-relaxed">{c.description}</span>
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
    { id: 'insurance_doc', label: 'Insurance Reply + Docs',  desc: 'Upload query & attachments' },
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

  const DocumentUploadPanel = () => (
    <div className="rounded-2xl border border-slate-700 overflow-hidden mb-4" style={{ backgroundColor: '#0d1f38' }}>
      <div className="flex items-center justify-between px-5 py-3 border-b border-slate-700">
        <p className="text-xs font-semibold uppercase tracking-widest text-slate-400">Insurance Documents</p>
        <span className="text-xs text-slate-500">PDF, JPG, PNG</span>
      </div>
      <div className="p-4 space-y-3">
        {uploadedFiles.length > 0 && (
          <div className="space-y-2">
            {uploadedFiles.map((f, i) => (
              <div key={i} className="flex items-center justify-between text-sm bg-slate-800 rounded-lg px-3 py-2">
                <span className="text-slate-200 truncate max-w-xs">{f.name}</span>
                <button onClick={() => setUploadedFiles(prev => prev.filter((_, j) => j !== i))}
                  className="text-slate-500 hover:text-red-400 ml-3 shrink-0">✕</button>
              </div>
            ))}
          </div>
        )}
        <label className="flex items-center gap-3 p-3 rounded-xl border border-dashed border-slate-600 hover:border-cyan-500 cursor-pointer transition-colors">
          <Upload size={18} style={{ color: '#0891b2' }} />
          <span className="text-sm text-slate-400">
            {uploadedFiles.length === 0 ? 'Upload insurance query letter, lab results, images…' : 'Add more files'}
          </span>
          <input type="file" accept="image/*,.pdf" multiple className="hidden" onChange={handleDocumentUpload} />
        </label>
        {uploadedFiles.length > 0 && (
          <p className="text-xs text-slate-500">Then record or upload audio below — dictate any additional instructions or leave silent to let the AI work from the documents alone.</p>
        )}
      </div>
    </div>
  );

  const RecordingUI = () => (
    <>
      {appState === 'idle' && (
        <>
        <ModeSelector />
        {dictationMode === 'insurance_doc' && <DocumentUploadPanel />}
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
            <p className="text-slate-400 text-sm min-h-[36px]">{LOADING_MESSAGES[loadingMsgIndex]}</p>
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
        <button onClick={clearSession}
          className="flex items-center gap-2 text-sm text-slate-400 hover:text-white px-3 py-2 rounded-lg border border-slate-700"
          style={{ backgroundColor: '#0d1f38' }}>
          <RotateCcw size={13} /> New
        </button>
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
              <p className="text-slate-500 italic text-sm">No document could be generated. The audio may contain no speech.</p>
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

      {dictationMode === 'consultation' && (
        <CodeSection
          title="CPT Codes"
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

          {appState === 'sent' ? (
            <div className="flex flex-col items-center space-y-4 py-8">
              <div className="w-16 h-16 rounded-full flex items-center justify-center" style={{ backgroundColor: '#0891b220' }}>
                <Send size={28} style={{ color: '#0891b2' }} />
              </div>
              <div className="text-center">
                <p className="text-white font-semibold text-lg">Results sent!</p>
                <p className="text-slate-400 text-sm mt-1">The computer should show the results automatically.</p>
              </div>
              {desktopGone && (
                <div className="w-full rounded-xl border border-amber-500/40 px-4 py-3 text-center" style={{ backgroundColor: '#78350f20' }}>
                  <p className="text-amber-400 text-sm font-semibold">⚠️ Computer session has changed</p>
                  <p className="text-amber-300/70 text-xs mt-1">The browser on the computer was closed or refreshed. Please rescan the new QR code, then tap Resend below.</p>
                </div>
              )}
              <button onClick={async () => {
                try {
                  await fetch('/api/session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sessionId, history, examination, assessment_and_plan: assessmentAndPlan, document: documentText, icd10_codes: icd10Codes, cpt_codes: cptCodes }),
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
                <RotateCcw size={16} /> Record Next Patient
              </button>
              <button onClick={() => setAppState('done')}
                className="text-xs text-slate-500 underline">
                View results on this phone
              </button>
            </div>
          ) : appState === 'done' ? (
            <ResultsView showSyncBadge />
          ) : appState === 'error' ? (
            <ErrorView />
          ) : (
            <RecordingUI />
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
              <RecordingUI />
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
                    If your computer mic is blocked, scan this QR code on your phone.
                    Results will appear here automatically.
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
                    <p className="text-xs text-slate-500">Or open this URL on your phone:</p>
                    <p className="font-mono text-xs text-slate-400 break-all">
                      {window.location.origin}?s=<span style={{ color: '#0891b2' }}>{sessionId}</span>
                    </p>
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
