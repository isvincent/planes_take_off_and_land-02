# 松山機場看飛機追蹤器

在臺北松山機場（TSA / RCSS）看飛機用的網頁 App：查今日航班的即時起降時間、依風向推估 10 / 28 跑道的起降方向，並附四個賞機點說明。

純 HTML、CSS、JavaScript，不需後端、不需建置工具，上傳 GitHub Pages 即可使用。

![桌面版畫面](screenshots/desktop.png)

<img src="screenshots/mobile.png" alt="手機版畫面" width="280">

## 功能

- **今日航班**：讀取交通部 TDX 當日動態，顯示預計時間、延誤與取消，並合併共掛班號。可依降落、起飛、國際・兩岸、國內篩選，或搜尋班號與航點。
- **下一班倒數**：分別倒數下一班降落與下一班起飛。
- **跑道方向**：依地面風向推估使用 10 或 28 跑道，也可手動預覽另一個方向。
- **賞機點指南**：飛機巷、觀景台、撫遠街、劍潭山，說明隨跑道方向更換。
- **RWD**：手機、平板、桌面各有對應版面，手機另有底部導覽與專用跑道圖。
- **PWA**：可安裝到主畫面，離線時仍可查閱班表與跑道方向。
- **戶外模式**：白底高對比配色，方便在陽光下閱讀。

## 檔案架構

```text
.
├── index.html                  首頁
├── manifest.json               PWA 設定（名稱、圖示、捷徑）
├── sw.js                       Service Worker（離線支援）
├── README.md
├── .nojekyll                   讓 GitHub Pages 原樣發布檔案
├── .gitignore
├── css/
│   └── styles.css              樣式、雙主題與 RWD 斷點
├── js/
│   ├── flights-data.js         跑道資訊、賞機點、離線備援班表
│   ├── api-service.js          風向與 TDX 航班資料讀取
│   └── app.js                  畫面與互動
├── icons/
│   ├── icon.svg
│   ├── icon-192.png
│   ├── icon-512.png
│   ├── icon-maskable-512.png   Android 自適應圖示
│   └── apple-touch-icon.png    iOS 主畫面圖示
└── screenshots/                安裝畫面與 README 使用
    ├── desktop.png
    └── mobile.png
```

## 上傳 GitHub 並發布

### 方法一：網頁上傳

1. 在 GitHub 按 **New repository**，例如命名為 `planes_take_off_and_land-02`，選擇 **Public**。
2. 按 **uploading an existing file**，將本資料夾內的**所有檔案與資料夾**拖入（`index.html` 要在最外層），再按 **Commit changes**。

### 方法二：使用 Git

本專案的儲存庫網址如下，若放到其他帳號請自行替換：

```bash
git init
git add .
git commit -m "松山機場看飛機追蹤器"
git branch -M main
git remote add origin https://github.com/isvincent/planes_take_off_and_land-02.git
git push -u origin main
```

### 啟用 GitHub Pages

1. 進入儲存庫的 **Settings → Pages**。
2. **Source** 選 `Deploy from a branch`，**Branch** 選 `main` 與 `/ (root)`，按 **Save**。
3. 稍候片刻，開啟 `https://isvincent.github.io/planes_take_off_and_land-02/`。

## 安裝到手機

- **Android／電腦 Chrome、Edge**：按右上角「安裝 App」。
- **iPhone／iPad**：用 Safari 開啟，按「分享」→「加入主畫面」。

## 本機預覽

Service Worker 需要 `http://localhost` 或 HTTPS，請勿直接雙擊 `index.html`：

```bash
python -m http.server 8080
```

再開啟 `http://localhost:8080`。

## 資料來源與限制

| 資料 | 來源 | 更新頻率 |
| --- | --- | --- |
| 當日航班 | [交通部 TDX](https://tdx.transportdata.tw/) | 訪客約 30 分鐘；填入金鑰後 5 分鐘 |
| 風向、氣溫 | [Open-Meteo](https://open-meteo.com/) | 10 分鐘 |
| 離線備援班表 | TDX 定期航班，2026-12-24 擷取 | 需手動更新 |

- **TDX 訪客模式每個 IP 每日限 20 次。** 同一網路（例如學校）的使用者共用額度，用完後會改顯示離線班表。可申請免費會員金鑰，從右上角「資料源」填入。
- **金鑰只存在使用者自己的瀏覽器**，請勿寫進程式碼或上傳到 GitHub。
- **跑道方向是推估值**：以氣象模式的風向計算，實際使用跑道以塔台指示為準。
- **離線班表會過時**：擷取自 2026-12-25 至 12-31 的一週班次，不含延誤與取消。改點後請更新 `js/flights-data.js`。
- TDX 目前未提供松山航班的機型，因此沒有機型篩選。

## 修改後更新網站

重新上傳檔案即可，已安裝的使用者連線後再次開啟就會取得新版。若新增了檔案，請一併加入 `sw.js` 的 `APP_SHELL` 清單，離線時才能使用。
