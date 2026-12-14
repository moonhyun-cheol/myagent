import { fetchOptionalRuntimes, installOptionalRuntimes } from '../api/myAgentClient';
import { confirmDialog } from './confirmDialog';

export async function ensureDocumentReader(current: () => boolean, notice: (message: string) => void) {
  const status = await fetchOptionalRuntimes();
  if (!current()) return false;
  const reader = status.optionals.find(item => item.id === 'markitdown');
  if (!reader) throw new Error('문서 읽기 기능 정보를 찾지 못했습니다.');
  if (status.busy) throw new Error('추가 기능 설치가 끝난 후 다시 보내세요.');
  if (!reader.installed && !status.readerExternal) {
    const approved = await confirmDialog({
      title: status.readerBroken ? '문서 읽기 기능 복구' : '문서 읽기 기능 설치',
      message: `첨부 문서를 읽으려면 ${reader.label} 기능이 필요합니다. 인터넷으로 다운로드합니다(${reader.size_hint ?? '용량 미확인'}). 설치 후 현재 요청을 전송합니다.`,
      confirmLabel: '설치하고 계속', cancelLabel: '나중에',
    });
    if (!current()) return false;
    if (!approved) {
      notice('전송하지 않았습니다. 설정 → 추가 기능에서 나중에 설치할 수 있습니다.');
      return false;
    }
    notice('문서 읽기 기능 설치 중… 대화나 입력을 변경하면 자동 전송하지 않습니다.');
    const result = await installOptionalRuntimes([reader.id]);
    if (!result.ok || !result.installed.includes(reader.id)) throw new Error(result.log || '설치 실패 · 다시 시도하세요.');
  }
  if (!current()) return false;
  notice('');
  return true;
}
