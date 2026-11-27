"""External robot-client template for future UR3e integration.

This client deliberately DOES NOT move a real robot. Implement UR3eAdapter only
after calibration, safety configuration, and testing in URSim / a controlled cell.
"""

import json
import os
import threading
import time
import traceback

import websocket

WS_URL = os.getenv("XIANGQI_WS_URL", "ws://127.0.0.1:3000/ws")


class RobotAdapter:
    """Stable interface between WebSocket transport and a physical/simulated robot."""
    def execute_move(self, command: dict, report):
        raise NotImplementedError


class UR3eAdapter(RobotAdapter):
    """TODO adapter: connect this implementation to ROS 2 + MoveIt 2 / UR driver.

    Required behavior:
      1. Validate the task and calibrated board-to-base transform.
      2. Plan collision-checked approach, pick, lift, transit, place, retreat.
      3. Execute at safe reduced speed during commissioning.
      4. Monitor protective stops, program state, tool I/O, and task cancellation.
      5. Return only after the physical task is complete; camera verifies the board.

    Do not send ROBOT_EXECUTION_DONE merely because a command was accepted.
    """
    def execute_move(self, command: dict, report):
        raise NotImplementedError(
            "UR3eAdapter chưa được cài đặt. Hãy tích hợp ROS 2/MoveIt 2, hiệu chuẩn "
            "board-to-base và kiểm tra an toàn trước khi bật điều khiển phần cứng."
        )


class RobotWebSocketClient:
    def __init__(self, adapter: RobotAdapter):
        self.adapter = adapter
        self.ws = None
        self.send_lock = threading.Lock()

    def send(self, payload: dict):
        if not self.ws or not self.ws.sock or not self.ws.sock.connected:
            return
        with self.send_lock:
            self.ws.send(json.dumps(payload, ensure_ascii=False))

    def report(self, task_id: str, phase: str, message: str, progress: int):
        self.send({
            "type": "ROBOT_STATUS",
            "taskId": task_id,
            "status": phase,
            "phase": phase,
            "message": message,
            "progress": progress,
        })

    def execute_task(self, command: dict):
        task_id = command.get("taskId", "unknown")
        try:
            self.adapter.execute_move(
                command,
                lambda phase, message, progress: self.report(task_id, phase, message, progress),
            )
            # The adapter must only return after actual motion completed successfully.
            self.send({"type": "ROBOT_EXECUTION_DONE", "taskId": task_id, "status": "SUCCESS"})
        except Exception as exc:
            self.send({
                "type": "ROBOT_EXECUTION_FAILED",
                "taskId": task_id,
                "status": "FAILED",
                "message": str(exc),
            })
            traceback.print_exc()

    def on_open(self, ws):
        self.ws = ws
        ws.send(json.dumps({"type": "HELLO", "role": "robot", "client": "ur3e-robot-controller"}))
        print(f"Connected as ROBOT_CLIENT -> {WS_URL}")
        print("WARNING: UR3eAdapter is a placeholder; no physical robot motion is implemented.")

    def on_message(self, ws, raw):
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            print("Ignored non-JSON server message")
            return
        if data.get("type") == "WELCOME":
            print("Registered with Xiangqi server")
        elif data.get("type") == "ROBOT_EXECUTE_MOVE":
            print("Received task:", data.get("taskId"), data.get("from"), "->", data.get("to"))
            threading.Thread(target=self.execute_task, args=(data,), daemon=True).start()
        elif data.get("type") == "PING":
            ws.send(json.dumps({"type": "PONG"}))

    def on_error(self, _ws, error):
        print("WebSocket error:", error)

    def on_close(self, _ws, status_code, message):
        self.ws = None
        print("Disconnected:", status_code, message)

    def run_forever(self):
        app = websocket.WebSocketApp(
            WS_URL,
            on_open=self.on_open,
            on_message=self.on_message,
            on_error=self.on_error,
            on_close=self.on_close,
        )
        app.run_forever(ping_interval=20, ping_timeout=10)


if __name__ == "__main__":
    # The placeholder raises NotImplementedError on any motion command.
    # Replace with your tested UR3eAdapter before hardware commissioning.
    client = RobotWebSocketClient(UR3eAdapter())
    while True:
        try:
            client.run_forever()
        except KeyboardInterrupt:
            break
        except Exception as exc:
            print("Client stopped:", exc)
        time.sleep(2)
