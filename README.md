# Xiangqi UR3e – Vision, Game Server & Robot Simulation

Project chạy thử hệ thống cờ tướng với camera iVCam, dashboard bàn cờ, AI và robot giả lập. Robot thật được tách thành client/adapter riêng để có thể thay sau này.

## 1. Các chức năng

- Nhận diện bàn cờ bằng `ChessboardDetector` và hai model ONNX hiện có.
- Camera gửi snapshot 10 × 9 lên Node.js qua WebSocket.
- Bộ ổn định nhận diện mới bỏ phiếu riêng từng giao điểm trên cửa sổ 7 frame; một vài ô nhiễu/che khuất được đánh dấu `UNKNOWN`, không làm mất toàn bộ trạng thái.
- Server suy luận một nước đi từ snapshot (bao gồm partial snapshot), nhưng chỉ commit khi đủ ít nhất 72/90 ô rõ và chỉ có đúng một nước hợp lệ.
- Dashboard tự cập nhật board state khi server commit nước đi.
- Có thể khởi tạo ván đấu trực tiếp từ thế cờ đang có trên camera, không bắt buộc xếp lại thế khai cuộc chuẩn.
- Server xác thực thế cờ nhập từ camera: đủ 90/90 giao điểm, đúng ma trận 10×9, đủ hai Tướng, giới hạn số quân và bên đang tới lượt.
- AI có ba mức `Dễ`, `Trung bình`, `Khó`.
- Cho chọn phe người chơi (Đỏ/Đen) và phe đi trước (Đỏ/Đen) khi bấm **Ván mới**.
- Robot ảo mô phỏng các pha gắp/nhấc/di chuyển/nhả/trở về.
- Hardware mode có handshake robot completion + camera verification. Không gửi lệnh tới robot thật trong Simulation.

## 2. Cấu trúc thư mục

```text
xiangqi_ur3e_system/
├── app.py
├── vision/
│   └── temporal_stabilizer.py
├── core/                         # Giữ từ project nhận diện gốc của bạn
│   └── chessboard_detector.py
├── onnx/                         # Giữ các model ONNX hiện tại
│   ├── pose/4_v6-0301.onnx
│   └── layout_recognition/nano_v3-0319.onnx
├── resources/                    # Ảnh quân cờ tùy chọn cho preview
├── server.js
├── server/
│   ├── server.js
│   ├── game_manager.js
│   └── robot_adapter.js
├── public/
│   ├── index.html
│   ├── css/dashboard.css
│   └── js/
│       ├── dashboard.js
│       └── xiangqi.js
├── robot_controller/
│   └── client_template.py
├── tests/
│   ├── smoke_test.js
│   └── test_temporal_stabilizer.py
├── package.json
└── requirements.txt
```

**Lưu ý:** `core/`, `onnx/`, `resources/` là tài nguyên nhận diện ở repository gốc của bạn. Hãy copy chúng vào project này; không có model hay detector implementation mới được train trong bản này.

## 3. Cài đặt trên Windows

### Node.js

Cài Node.js LTS, mở terminal tại thư mục `xiangqi_ur3e_system`:

```bash
copy .env.example .env
npm install
npm run check
npm test
npm start
```

Dashboard: `http://localhost:3000`

### Python

Dùng đúng virtual environment mà bạn đã chạy được `ChessboardDetector`:

```bash
python -m pip install -r requirements.txt
python -m py_compile app.py vision/temporal_stabilizer.py
python -m unittest tests/test_temporal_stabilizer.py -v
python app.py
```

Gradio camera: `http://localhost:7860`

Nếu đã có các package ONNX/OpenCV trong môi trường cũ, không cần tạo môi trường mới; chỉ cài các dependency còn thiếu.

## 4. Cấu hình một ván mới

Trên thanh điều khiển dashboard, chọn:

- **Người chơi:** Đỏ hoặc Đen.
- **Lượt hiện tại:** Đỏ hoặc Đen (đặc biệt quan trọng khi nhập thế cờ đang chơi dở từ camera).
- **Độ khó:** Dễ, Trung bình hoặc Khó.

Chọn **bên đang tới lượt** trong ô *Lượt hiện tại*. Khi bấm **Ván chuẩn**, lựa chọn này là bên đi đầu tiên. Khi bấm **Bắt đầu từ camera**, đây là bên thực sự tới lượt ở thế cờ đang quan sát. Hai cách bắt đầu:

- **Ván chuẩn**: đặt bàn mô phỏng về thế khai cuộc cờ tướng tiêu chuẩn. Nếu Camera input đang bật, bàn vật lý phải khớp thế chuẩn trước khi đi.
- **Bắt đầu từ camera**: lấy snapshot ổn định gần nhất từ iVCam làm chính xác vị trí khởi tạo của ván. Không cần xếp lại quân về thế ban đầu. Nút chỉ bật khi camera online và đã nhận diện đủ 90/90 ô.

Khi nhập từ camera, ô *Lượt hiện tại* là bên được đi ngay sau thời điểm chụp snapshot. Hãy chọn đúng bên đang tới lượt trên bàn thật. Nếu chọn sai bên trong thế đang bị chiếu, server sẽ từ chối và gợi ý đổi bên.

Lịch sử trước khi nhập thế cờ không thể khôi phục chỉ từ ảnh bàn cờ; vì vậy lịch sử và số nước đi bắt đầu từ 0 tại thế cờ được nhập. Bàn quân bị ăn trước đó cũng không thể suy ra chính xác chỉ từ vị trí hiện tại.

Quy ước bàn cờ vẫn cố định: Đen ở hàng 0, Đỏ ở hàng 9; cột 0 ở bên trái dashboard. Nếu camera của bạn nhìn từ hướng ngược lại, cần hiệu chỉnh orientation ở lớp chuyển đổi camera trước khi chạy ván thật.

Mức AI hiện dùng:

- **Dễ:** đánh giá một ply, chọn ngẫu nhiên trong nhóm tối đa 6 nước có điểm tĩnh tốt.
- **Trung bình:** Minimax + Alpha-Beta depth 2.
- **Khó:** Minimax + Alpha-Beta depth 3.

## 5. Camera tự cập nhật bàn cờ mô phỏng như thế nào?

1. `app.py` nhận frame từ iVCam, gọi detector và đổi ký hiệu thành mã quân dùng chung.
2. `TemporalBoardStabilizer` bỏ phiếu từng giao điểm trong 7 frame. Ô trống là `null`; ô không rõ là `UNKNOWN`.
3. Nếu có ít nhất 72/90 ô rõ, Python gửi `BOARD_SNAPSHOT`.
4. Node server so sánh snapshot với trạng thái game hiện tại. Các ô `UNKNOWN` được xem là wildcard, nhưng các ô đã nhận diện phải khớp chính xác.
5. Server thử mọi nước hợp lệ của phe đang đến lượt. Chỉ khi có đúng một nước phù hợp, server mới commit và phát `BOARD_STATE`.
6. Dashboard nhận `BOARD_STATE` rồi render lại bàn cờ.
7. Robot ảo thực hiện lượt của phe đối diện.

### Bắt đầu từ thế cờ đang có trên camera

1. Bật camera input và chờ Gradio hiển thị snapshot ổn định.
2. Chờ dashboard báo `90/90 ô rõ`; nếu chưa đủ, kiểm tra lại góc camera/ánh sáng và chờ snapshot tiếp theo.
3. Chọn **Người chơi**, **Lượt tiếp** (bên thực sự tới lượt trên bàn) và **Độ khó**.
4. Bấm **Bắt đầu từ camera**. Dashboard board sẽ được thay thế bằng đúng ma trận camera vừa nhận.
5. Server kiểm tra hai Tướng, số quân tối đa, vị trí Tướng/Sĩ/Tượng và trạng thái chiếu. Nếu không hợp lệ hoặc chưa đủ dữ liệu, hệ thống từ chối khởi tạo và không tự suy đoán.
6. AI/robot bắt đầu từ vị trí được nhập. Nếu bên đi trước là phe robot trong Simulation, robot ảo sẽ đi ngay; nếu là phe người chơi, camera tiếp tục theo dõi nước đi tiếp theo.

Mỗi snapshot camera được lưu như quan sát mới nhất tại server. Snapshot phải còn mới (mặc định tối đa 12 giây) khi bấm bắt đầu; có thể chỉnh `CAMERA_SNAPSHOT_MAX_AGE_MS` trong `.env`.

Trong Simulation có camera kết nối, sau khi robot ảo đi xong server sẽ yêu cầu bạn phản ánh nước đi robot lên bàn vật lý để camera xác nhận đồng bộ trước khi tới lượt tiếp theo. Đây là hành vi có chủ ý: robot hiện chỉ là giả lập, không di chuyển quân vật lý.

Nếu camera liên tục trả về nhiều ô UNKNOWN hoặc snapshot không khớp nước hợp lệ, server sẽ từ chối snapshot thay vì đoán một nước đi. Kiểm tra camera nhìn đủ 90 giao điểm, bàn phẳng, giảm phản chiếu/bóng tay và kiểm tra `Camera board snapshot` trên dashboard.

## 6. Xử lý nhận diện khi ván kéo dài

Các tham số temporal consensus có thể chỉnh trong `.env` (sao chép từ `.env.example` nếu cần):

```env
BOARD_STABLE_WINDOW=7
BOARD_STABLE_MIN_VOTES=4
BOARD_STABLE_MIN_RATIO=0.55
BOARD_MIN_KNOWN_CELLS=72
BOARD_REPUBLISH_SECONDS=4.0
CAMERA_SNAPSHOT_MAX_AGE_MS=12000
```

Ý nghĩa:

- `WINDOW=7`: số frame gần nhất được dùng để bỏ phiếu từng ô.
- `MIN_VOTES=4`: mỗi ô cần tối thiểu bốn phiếu đồng thuận.
- `MIN_RATIO=0.55`: tỷ lệ đồng thuận tối thiểu trên các lần nhận diện không bị UNKNOWN.
- `MIN_KNOWN_CELLS=72`: tối thiểu 72 ô phải rõ mới gửi snapshot.
- `REPUBLISH_SECONDS=4`: gửi lại board không đổi định kỳ để hỗ trợ đồng bộ/reconnect.

Nếu detector mất hẳn keypoints hoặc phân loại sai liên tục do thay đổi góc nhìn, bộ lọc thời gian không thể tự sửa hình học đầu vào. Hãy cố định camera và bàn cờ; nếu cần, cải tiến `core/chessboard_detector.py` để giữ/tái sử dụng homography đã hiệu chuẩn. Ảnh bàn bị cong, nhăn hoặc camera không vuông góc có thể làm pose detection mất ổn định.

## 7. WebSocket contract chính

Camera → server:

```json
{
  "type": "BOARD_SNAPSHOT",
  "source": "ivcam",
  "sequence": 42,
  "timestamp": 1794380000000,
  "stable": true,
  "knownCells": 88,
  "board": [["b_r", null, "UNKNOWN"]]
}
```

Ma trận ví dụ ở trên đã rút gọn; payload thực tế phải là 10 × 9.

Server → dashboard:

- `BOARD_STATE`: trạng thái chính thức của ván cờ.
- `VISION_PREVIEW`: snapshot camera gần nhất.
- `VISION_MOVE_REJECTED`: snapshot chưa khớp một nước đi hợp lệ.
- `SIMULATION_SYNC_REQUIRED`: cần phản ánh nước robot ảo lên bàn thật.
- `GAME_OVER`: bên thắng, dùng ký hiệu chuẩn `r` (Đỏ) hoặc `b` (Đen).
- `ROBOT_TASK_STARTED`, `ROBOT_STATUS`, `ROBOT_EXECUTION_DONE`: tiến trình robot.

Dashboard → server:

- `RESET_GAME` với `humanSide`, `firstTurn`, `difficulty`: tạo ván mới từ thế khai cuộc chuẩn.
- `START_FROM_CAMERA` với `humanSide`, `firstTurn`, `difficulty`: khởi tạo từ snapshot hiện tại của camera; `firstTurn` là bên đang tới lượt.
- `SET_CAMERA_INPUT`, `SET_EXECUTION_MODE`, `DASHBOARD_MOVE_REQUEST`.

## 8. Robot adapter

`server/robot_adapter.js` giả lập các pha chuyển động. `robot_controller/client_template.py` là khung client robot độc lập. Khi tích hợp UR3e thật:

- Không điều khiển UR3e trực tiếp từ JavaScript dashboard.
- Robot client phải chuyển `ROBOT_EXECUTE_MOVE` thành tác vụ pick/place đã hiệu chuẩn.
- Chỉ báo `ROBOT_EXECUTION_DONE: SUCCESS` sau khi controller xác nhận hoàn tất tác vụ.
- Server chỉ commit robot move khi robot done và camera xác nhận bàn cờ đích.
- Hardware cần interlock và xác nhận an toàn; E-stop vật lý và chức năng safety của UR không được thay bằng nút trên web.

## 9. Chạy kiểm thử

```bash
npm run check
npm test
python -m unittest tests/test_temporal_stabilizer.py -v
python -m py_compile app.py vision/temporal_stabilizer.py robot_controller/client_template.py
```

Các test bao gồm: luật và suy luận nước đi, snapshot partial có UNKNOWN, robot giả lập, chọn phe/người đi trước, các mức difficulty, mã winner, handshake Hardware và bộ lọc temporal voting.

## 10. Network và an toàn

- Node bind mặc định `127.0.0.1`; không mở server điều khiển robot ra LAN nếu chưa có authentication, firewall và network segmentation.
- ARM phần mềm không thay thế E-stop vật lý, protective stop, safety planes hoặc đánh giá rủi ro cell.
- Robot simulator 2D chỉ minh họa task/phase, không phải mô hình động học UR3e, không collision checking và không thay thế URSim/MoveIt.
