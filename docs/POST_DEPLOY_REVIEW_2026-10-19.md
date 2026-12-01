# 결제 배포 후 경계 재검토

이 문서는 이전 결제 수정·배포 후 새로 확인한 미해결 항목이다. 제품 소스나 운영 설정은 이번에 바꾸지 않았다.

| 우선 | 문제·합성 결과 | 수정 완료 조건 |
|---|---|---|
| 1 | incomplete→active에서 권한은 발급되지만 outbox0개. `polar-billing.ts:27,76`이 선행 구독 상태 존재를 최초 라이선스 발급과 혼동 | 상태 선행 시 최초 발급·메일1건, 중복·동시 전달·이관 권한에는 재발송 없음 |
| 1 | 옛 Solo와 새 Analyst가 유효할 때 옛 Solo 해지 예약으로 고객 plan이 Solo로 하향. `:70`이 최신 이벤트 기준 선택 | 유효 상위 권한 보존·종료 시 하위 권한 복귀·lifetime/사용량 보존 |
| 1 | 새 기간 cycled와 합성 order.paid 후에도 옛 월 사용량2000회·quota_exceeded 유지 | 구독 기간/월 한도 계약과 once-per-period 갱신. 늦은 주문·중복·요금제 변경으로 무료 재충전되지 않음 |
| 2 | `license.ts:236`의 선조회 한도 판정 뒤 별도 증가. 잔여1회에서 동시2요청 성공·2001회 | 권한·기간·한도와 차감을 원자적으로 처리, 성공1·초과1 |
| 2 | 앞10메일이 반복 실패하면 뒤 정상 수신자는3회 cron 처리 후 시도0. `polar-billing.ts:89` LIMIT 선택에 공정 순서 없음 | 재시도시각·안정적 정렬·backoff로 정상 뒤 메일 진행, idempotency 유지 |

Polar cycled는 결제 성공을 의미하지 않는다. 결제 후 갱신이 필요하면 order.paid와 기간을 대조해야 한다. 실제 계정의 webhook 버전·등록 이벤트는 아직 확인하지 않았다. hosted MCP/cache 정지·watchlist 기본 비활성화는 유지한다.

근거·공식 계약·재현 명령과 실제 운영/합성 구분은 [통합 후속 검토](../../_workspace/POST_DEPLOY_REVIEW_2026-10-19.md), [결과 JSON](../../_workspace/postdeploy-review-20261019/billing-probe.json)을 따른다. 소스 hash는 직전 배포 명세와 일치했다. 운영 피해·실결제·입금·재배포를 확인한 결과는 아니다.
