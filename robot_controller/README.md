# Robot client integration point

`client_template.py` là transport client, không phải UR3e driver. Nó đăng ký `role=robot` và nhận event `ROBOT_EXECUTE_MOVE`.

## Adapter boundary

Triển khai class `UR3eAdapter.execute_move(command, report)`:

- `command.from` / `command.to`: ô nguồn/đích theo chỉ số 0-based `(row, col)`.
- `command.piece`: mã quân, ví dụ `b_n`.
- `command.capturedPiece`: quân tại ô đích trước nước đi, hoặc `null`.
- `command.operation`: `PICK_AND_PLACE` hoặc `CAPTURE_AND_MOVE`.
- `report(phase, message, progress)`: callback gửi telemetry về Node server.

Với `CAPTURE_AND_MOVE`, trình tự nên là: gắp quân bị ăn tại ô đích → đặt vào rack đã hiệu chuẩn → gắp quân nguồn → đặt vào ô đích → về safe pose.

Chỉ return khỏi `execute_move` khi chuyển động thực tế đã hoàn tất. Transport sẽ gửi `ROBOT_EXECUTION_DONE`; server vẫn đợi camera xác minh board. Khi lỗi, raise exception để transport gửi `ROBOT_EXECUTION_FAILED`.

## UR3e implementation

Bạn có thể kết nối adapter tới ROS 2 + UR Driver + MoveIt 2 hoặc API điều khiển UR đã kiểm thử. Không đưa các tọa độ suy đoán vào code. Trước khi enable phần cứng:

1. Hiệu chuẩn `board -> robot base` và TCP đầu gắp.
2. Tạo collision objects cho bàn, quân cờ, rack quân bị ăn và vùng cấm.
3. Kiểm tra reachability, singularity, giới hạn joint và quỹ đạo.
4. Test trong URSim, sau đó commissioning với tốc độ giảm và người giám sát.
5. Chỉ báo task SUCCESS sau khi actuator xác nhận đã hoàn thành; camera mới là lớp xác minh cuối.

`UR3eAdapter` hiện cố ý ném `NotImplementedError`, do đó không thể làm robot thật chuyển động nếu chưa được bạn triển khai.
