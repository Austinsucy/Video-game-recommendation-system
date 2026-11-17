from backend.app.env import load_env_file


def test_env_file_is_parsed_without_overriding_set_variables(tmp_path):
    env_file = tmp_path / ".env"
    env_file.write_text(
        "# a comment\n\nPLAIN=one\nQUOTED=\"two words\"\nSINGLE='three'\n"
        "  SPACED = four \nSET_ALREADY=from-file\nno equals sign\n=novalue\nEMPTY=\n"
    )
    environ = {"SET_ALREADY": "from-shell"}
    load_env_file(env_file, environ)
    assert environ == {
        "PLAIN": "one",
        "QUOTED": "two words",
        "SINGLE": "three",
        "SPACED": "four",
        "SET_ALREADY": "from-shell",
        "EMPTY": "",
    }


def test_a_byte_order_mark_and_an_export_prefix_are_accepted(tmp_path):
    env_file = tmp_path / ".env"
    env_file.write_bytes("\ufeffSTEAM_API_KEY=first\nexport OTHER=\"second\"\n".encode("utf-8"))
    environ = {}
    load_env_file(env_file, environ)
    assert environ == {"STEAM_API_KEY": "first", "OTHER": "second"}


def test_a_missing_env_file_is_fine(tmp_path):
    environ = {}
    load_env_file(tmp_path / "nope.env", environ)
    assert environ == {}
