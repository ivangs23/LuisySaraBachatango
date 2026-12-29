'use client';

import { useState, type FormEvent } from 'react';
import { useLanguage } from '@/context/LanguageContext';
import { DIGITAL_EXECUTION_LABEL } from '@/utils/legal/digital-execution';
import buttonStyles from './SubscribeButton.module.css';
import styles from './BuyCourseButton.module.css';

interface BuyCourseButtonProps {
  courseId: string;
  label?: string;
}

/**
 * Compra con la sesión iniciada. Pide la misma casilla de acceso inmediato que
 * el formulario de la página de venta; `/api/checkout` la exige también.
 */
export default function BuyCourseButton({ courseId, label = 'Comprar curso' }: BuyCourseButtonProps) {
  const { locale } = useLanguage();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const handleBuy = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const acceptDigitalExecution = new FormData(e.currentTarget).get('acceptDigitalExecution') === 'on';
    setLoading(true);
    setFailed(null);
    try {
      const response = await fetch('/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ courseId, acceptDigitalExecution }),
      });

      const data = await response.json() as { url?: string; error?: string };
      if (!response.ok) throw new Error(data.error ?? 'Error al crear la sesión de pago');
      if (!data.url) throw new Error('No se recibió URL de pago');
      window.location.href = data.url;
    } catch (error: unknown) {
      console.error(error);
      setFailed(error instanceof Error ? error.message : 'Error desconocido');
      setLoading(false);
    }
  };

  return (
    <form onSubmit={handleBuy} className={styles.form}>
      <label className={styles.consent}>
        <input name="acceptDigitalExecution" type="checkbox" required />
        <span>{DIGITAL_EXECUTION_LABEL[locale] ?? DIGITAL_EXECUTION_LABEL.es}</span>
      </label>
      {failed && <p role="alert" className={styles.error}>{failed}</p>}
      <button type="submit" disabled={loading} className={buttonStyles.button}>
        {loading ? 'Procesando...' : label}
      </button>
    </form>
  );
}
