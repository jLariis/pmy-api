import { baseSubject, classifyRequest, DEFAULT_RULES, guidesInText, isForward, isReply, isSystemMail, parseDeadline } from './request-rules.util';

const t = (s: string) => classifyRequest(s, DEFAULT_RULES);

describe('classifyRequest (asuntos reales)', () => {
  it('reconoce lo que piden', () => {
    expect(t('RV: ALTA PRIORIDAD')).toBe('entregar');
    expect(t('APOYO ENTREGA 386285486715 & 385508656972')).toBe('entregar');
    expect(t('AGILIZAR ENTREGA 385204468164')).toBe('entregar');
    expect(t('Re: REGRESO A BODEGA 385058046303')).toBe('regresar');
    expect(t('RE: URGENTE GUIAS PARA RETORNO')).toBe('regresar');
    expect(t('ACTUALIZACION GUIA 880118469821')).toBe('localizar');
    expect(t('Actualización de escaneo 879966721593')).toBe('localizar');
    expect(t('ACTUALIZACION DE GUIA 879966721593')).toBe('localizar');
    expect(t('POD NO RECONOCIDO 385269365148')).toBe('aclarar');
    expect(t('REFERENCIAS 384713092620')).toBe('referencias');
  });
  it('una guía en el asunto sin regla queda sin clasificar', () => {
    expect(t('ENTREGA 385204468164, 385204468165')).toBe('otro');
  });
  it('lo que se sube o no trae guías no es solicitud', () => {
    expect(t('PREALERTA HMOA-CENA-CULA-LOMA 18/12/26')).toBeNull();
    expect(t('CARGA YAQUI SUR (VIA CORTA) 12/18/26')).toBeNull();
    expect(t('PREALERTA 818861721255')).toBeNull();
    expect(t('BASE DE DATOS 12/12/26')).toBeNull();
  });
  it('los avisos del propio sistema nunca son solicitud', () => {
    for (const s of ['🔴 Envíos con Prioridad Alta en Descarga', 'RV: 🔴 Envíos con Prioridad Alta en Inventario']) {
      expect(isSystemMail(s)).toBe(true);
      expect(t(s)).toBeNull();
    }
  });
});

describe('asunto e hilo', () => {
  it('quita prefijos y distingue respuesta de reenvío', () => {
    expect(baseSubject('RE: RV: Re:  Alta   Prioridad ')).toBe('ALTA PRIORIDAD');
    expect(isReply('Re: APOYO')).toBe(true);
    expect(isForward('RV: APOYO')).toBe(true);
    expect(isForward('FWD: APOYO')).toBe(true);
    expect(isReply('REGRESO A BODEGA')).toBe(false);
  });
});

describe('guidesInText', () => {
  it('lee guías de 12 dígitos, con espacios y sin repetir', () => {
    expect(guidesInText('385269365148, 385269365148\n8800 7508 7146')).toEqual(['385269365148', '880075087146']);
  });
  it('no confunde teléfonos ni números más largos', () => {
    expect(guidesInText('(615) 106-8874 PH 6131165752 +526121234567 1234567890123')).toEqual([]);
  });
  it('DHL usa 10 dígitos con etiqueta', () => {
    expect(guidesInText('AWB : 1234567890 tel 6441234567', 'dhl')).toEqual(['1234567890']);
  });
});

describe('parseDeadline (hora de Hermosillo)', () => {
  const at = new Date('2026-12-19T23:00:00Z');
  it('formatos reales de FedEx (mes/día)', () => {
    expect(parseDeadline('Dar respuesta antes del día 12/21, 19:00 hrs, o se procederá', at)?.toISOString()).toBe('2026-12-22T02:00:00.000Z');
    expect(parseDeadline('Actualizar estatus antes de las 16 hrs del 12/21/26 para evitar', at)?.toISOString()).toBe('2026-12-21T23:00:00.000Z');
  });
  it('día/mes cuando el mes no puede ser', () => {
    expect(parseDeadline('antes del día 21/12, 18:00 hrs', at)?.toISOString()).toBe('2026-12-22T01:00:00.000Z');
  });
  it('cruza de año', () => {
    expect(parseDeadline('antes del día 01/02, 10:00 hrs', new Date('2026-12-30T18:00:00Z'))?.toISOString()).toBe('2027-01-02T17:00:00.000Z');
  });
  it('sin límite o fecha imposible → null', () => {
    expect(parseDeadline('sin escaneos desde el 12/12/26', at)).toBeNull();
    expect(parseDeadline('antes del día 13/45, 19:00 hrs', at)).toBeNull();
  });
});
