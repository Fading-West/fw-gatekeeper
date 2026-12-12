import { createRoot } from 'react-dom/client';
import { ToastProvider, useToast } from '../Toast';
import '../../app/globals.css';

const kioskName = 'SyntheticKiosk'.repeat(6);

function Fixture() {
  const { toast } = useToast();
  return (
    <main className="mx-auto max-w-2xl space-y-4 p-6">
      <h1 className="page-title">Kiosk registration</h1>
      <button className="btn-primary" onClick={() => toast(`Kiosk "${kioskName}" registered`)}>
        Show sample confirmation
      </button>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<ToastProvider><Fixture /></ToastProvider>);
