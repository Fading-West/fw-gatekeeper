import { createRoot } from 'react-dom/client';
import Sidebar from '../Sidebar';
import NotFound from '../../app/not-found';
import '../../app/globals.css';

createRoot(document.getElementById('root')!).render(
  <>
    <Sidebar />
    <main className="md:ml-[260px]"><NotFound /></main>
  </>,
);
