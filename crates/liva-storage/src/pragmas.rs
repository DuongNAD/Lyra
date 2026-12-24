use rusqlite::Connection;

/// Configures the SQLite connection with pragmas optimized for performance and WAL mode.
pub fn configure_connection(conn: &Connection, read_only: bool) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        PRAGMA cache_size = -2000;
        PRAGMA page_size = 4096;
        PRAGMA mmap_size = 268435456;
        PRAGMA temp_store = MEMORY;
    ",
    )?;

    if read_only {
        conn.execute_batch(
            "
            PRAGMA synchronous = NORMAL;
            PRAGMA query_only = ON;
        ",
        )?;
    } else {
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA journal_size_limit = 67108864;
            PRAGMA wal_autocheckpoint = 1000;
        ",
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ld05_05_read_only_connection_enforces_query_only_pragma() {
        let conn = Connection::open_in_memory().expect("mở SQLite in-memory");
        conn.execute("CREATE TABLE t (x INTEGER NOT NULL)", [])
            .expect("tạo bảng thử");
        conn.execute("INSERT INTO t (x) VALUES (42)", [])
            .expect("ghi dữ liệu ban đầu");

        configure_connection(&conn, true).expect("cấu hình kết nối read_only");

        let read_val: i64 = conn
            .query_row("SELECT x FROM t LIMIT 1", [], |r| r.get(0))
            .expect("truy vấn SELECT trên kết nối read_only phải thành công");
        assert_eq!(read_val, 42);

        let write_err = conn
            .execute("INSERT INTO t (x) VALUES (99)", [])
            .expect_err("LD05-05: kết nối read_only phải chặn INSERT bằng PRAGMA query_only = ON");
        assert!(
            write_err.to_string().to_lowercase().contains("readonly"),
            "thông điệp lỗi phải báo readonly database, nhận: {write_err}"
        );
    }
}
