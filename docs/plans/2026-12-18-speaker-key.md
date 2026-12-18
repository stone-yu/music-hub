# Speaker APPKEY Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 由网页管理员为当前 APPKEY 授权，鸿蒙不再重复登录。

**Architecture:** 服务端每次校验密钥和授权，仅开放设备控制与记录等必要接口。网页管理权限，鸿蒙只消费权限。

**Tech Stack:** Fastify、JavaScript、Flutter OHOS。

---

1. 在 server/test/xiaoai-auth.test.ts 覆盖默认拒绝、网页授权、撤销及轮换。在 server/src/routes/settings.ts 和 xiaoai.ts 落实校验。运行 `cd server && npx tsx --test test/xiaoai-auth.test.ts`，确认由失败转为通过。
2. 在 web/index.html 与 web/app.js 添加开关，读取 auth.speakerEnabled，POST /api/v1/settings/apikey/speaker，提交 {speakerEnabled:true/false}。用模拟接口检查取消、失败、开启和关闭，执行 `node --check web/app.js`。
3. 鸿蒙 lib/services/speaker_client.dart 和 lib/ui/pages/speaker_page.dart 改用已存密钥，不跟随跳转。运行 `flutter test --no-pub test/speaker_page_test.dart`，验证不访问登录接口、授权失败有指引。更新 docs/xiaoai.md。