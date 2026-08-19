-- 등기부등본 캐시 키에 발급 옵션을 포함시킨다.
--
-- 발급 옵션(말소사항 포함 여부, 매매목록·공동담보 포함 여부)이 바뀌면 같은 부동산이라도
-- 내용이 다른 PDF가 나온다. 그런데 기존 캐시는 uniq_no 하나로만 키가 잡혀 있어서, 옵션을
-- 바꿔도 DOCUMENT_TTL(24시간) 안에는 옛 옵션으로 받아둔 PDF가 그대로 반환됐다.
-- 화면에는 바뀐 것이 없어 보이는데 건당 700원은 이미 나간 상태가 된다.
--
-- 기존 행의 options_key는 'legacy'로 채운다. 어떤 옵션으로 받은 PDF인지 알 수 없으니
-- 새 옵션 조회와는 절대 매칭되지 않게 두고, cleanup cron이 TTL 만료 시 R2까지 정리한다.
--
-- 주의: 이 파일은 한 번만 실행한다. SQLite의 ALTER TABLE ADD COLUMN에는 IF NOT EXISTS가
-- 없어서 재실행하면 "duplicate column name: options_key"로 실패한다. 실패해도 데이터는
-- 바뀌지 않으므로, 이미 적용된 환경에서 그 오류가 나면 무시해도 된다.

ALTER TABLE property_register_documents ADD COLUMN options_key TEXT NOT NULL DEFAULT 'legacy';

DROP INDEX IF EXISTS idx_property_register_documents_uniq_no;

CREATE UNIQUE INDEX IF NOT EXISTS idx_property_register_documents_uniq_no_options
  ON property_register_documents(uniq_no, options_key);
