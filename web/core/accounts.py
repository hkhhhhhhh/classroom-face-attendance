"""Self-service accounts. No roles, school affiliation or approval step."""
import re
from werkzeug.security import check_password_hash, generate_password_hash

from . import database
from .store import require


def username(value):
    require(isinstance(value, str) and re.fullmatch(r"[\w.-]{2,32}", value.strip()),
            "用户名为 2 到 32 位，可用中文、字母、数字、点、下划线和短横线。")
    name = value.strip().lower()
    require(len(name) <= 32, "用户名过长。")
    return name


def register(target, name, password):
    require(name != "teacher", "此用户名已保留，请换一个用户名。", 409)
    require(isinstance(password, str) and 8 <= len(password) <= 128 and password.strip(),
            "请设置 8 到 128 位密码，不能全为空格。")
    digest = generate_password_hash(password, method="scrypt")
    with database.transaction(target) as db:
        created = db.execute("""INSERT INTO accounts(username,password_hash) VALUES(?,?)
                                ON CONFLICT(username) DO NOTHING RETURNING username""",
                             (name, digest)).fetchone()
        require(created, "用户名已被使用，请直接登录或换一个用户名。", 409)


def authenticate(target, name, password):
    with database.transaction(target) as db:
        row = db.execute("SELECT password_hash FROM accounts WHERE username=?", (name,)).fetchone()
    require(row and row["password_hash"] and isinstance(password, str) and len(password) <= 128
            and check_password_hash(row["password_hash"], password), "用户名或密码错误。", 401)
